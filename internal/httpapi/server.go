package httpapi

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/cuipengdba/dbsphere"
	"github.com/cuipengdba/dbsphere/internal/ai"
	"github.com/cuipengdba/dbsphere/internal/assets"
	"github.com/cuipengdba/dbsphere/internal/collectorstate"
	"github.com/cuipengdba/dbsphere/internal/security"
	storepkg "github.com/cuipengdba/dbsphere/internal/store"
	"github.com/cuipengdba/dbsphere/internal/trace"
)

type HealthStore interface{ Health(context.Context) error }
type CollectionReader interface {
	ReadCollection(context.Context, string) (any, bool, error)
}
type ScopedCollectionReader interface {
	ReadScopedCollection(context.Context, string, []string) (any, bool, error)
}
type EventPager interface {
	EventPage(context.Context, storepkg.EventPageQuery, []string) (any, error)
}
type AssetPager interface {
	AssetPage(context.Context, storepkg.AssetPageQuery, []string) (any, error)
}
type EventOverviewReader interface {
	EventOverview(context.Context, []string) (any, error)
}
type MonitoringSeriesReader interface {
	MonitoringSeries(context.Context, []string, url.Values) (any, error)
}
type AssetStore interface {
	AssetByID(context.Context, string) (json.RawMessage, error)
	CreateAsset(context.Context, assets.Input, []byte) (json.RawMessage, error)
	UpdateAsset(context.Context, string, assets.Input, []byte) (json.RawMessage, error)
	DeleteAsset(context.Context, string) (bool, error)
}

var assetPath = regexp.MustCompile(`^/api/assets/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`)
var assetCheckPath = regexp.MustCompile(`^/api/assets/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/check$`)
var rawSamplePath = regexp.MustCompile(`^/api/assets/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/samples/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`)
var rawTracePath = regexp.MustCompile(`^/api/assets/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/traces/([0-9a-f]{32})$`)
var eventPath = regexp.MustCompile(`^/api/events/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`)
var eventReportPath = regexp.MustCompile(`^/api/events/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/report$`)
var eventAuditPath = regexp.MustCompile(`^/api/events/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/audit$`)
var eventAIPath = regexp.MustCompile(`^/api/events/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/ai-summary$`)
var eventAIQuestionPath = regexp.MustCompile(`^/api/events/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/ai-question$`)
var eventWorkOrdersPath = regexp.MustCompile(`^/api/events/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/work-orders$`)
var workOrderDecisionPath = regexp.MustCompile(`^/api/work-orders/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/(approve|reject)$`)
var workOrderExecutePath = regexp.MustCompile(`^/api/work-orders/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/execute$`)
var eventAckPath = regexp.MustCompile(`^/api/events/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/ack$`)
var eventDecisionPath = regexp.MustCompile(`^/api/events/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/rca-decision$`)
var eventResponsePath = regexp.MustCompile(`^/api/events/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/response$`)
var assetSectionPath = regexp.MustCompile(`^/api/assets/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/(samples|sql|sql-window|slow-logs|sql-plans|series|capacity|catalog|replication|backup|environment|wait-history|lock-history|query-traces|monitoring-context|instance-history|wallboard-history|wait-captures|changes|container-storage|readiness|collection-history|pg-performance|engine-diagnosis|ha-history)$`)
var slowLogImportPath = regexp.MustCompile(`^/api/assets/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/slow-logs/import$`)
var rawSQLPath = regexp.MustCompile(`^/api/assets/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/(slow-logs|sql-plans)/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`)
var alertRulePath = regexp.MustCompile(`^/api/alert-rules/([a-z][a-z0-9_]{1,63})$`)
var inspectionTemplatePath = regexp.MustCompile(`^/api/inspection-templates/([a-z][a-z0-9_]{1,63})$`)
var inspectionRetryPath = regexp.MustCompile(`^/api/inspection-runs/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/retry$`)
var inspectionReportPath = regexp.MustCompile(`^/api/inspection-runs/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/report$`)
var silencePath = regexp.MustCompile(`^/api/silences/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`)
var notificationRetryPath = regexp.MustCompile(`^/api/notifications/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/retry$`)
var eventDeliveryRetryPath = regexp.MustCompile(`^/api/events/(` + accessUUID + `)/deliveries/(` + accessUUID + `)/retry$`)
var eventDeliveriesPath = regexp.MustCompile(`^/api/events/(` + accessUUID + `)/deliveries$`)

type AssetChecker interface {
	CheckAsset(context.Context, string, []byte) (storepkg.CheckResult, error)
}
type EventStore interface {
	EventByID(context.Context, string) (any, error)
	AcknowledgeEvent(context.Context, string) (any, error)
	RawSample(context.Context, string, string) (any, error)
	RawTrace(context.Context, string, string) (any, error)
	RecordRCADecision(context.Context, string, string, string, string) error
}
type EventReportReader interface {
	EventReport(context.Context, string, string) (string, error)
}
type EventResponseStore interface {
	RecordEventResponse(context.Context, string, string, string, string) error
}
type EventAIStore interface {
	EventAIEvidence(context.Context, string) (string, []string, error)
	ReserveAIInvocation(context.Context, string, string, int) (string, error)
	ReserveAIQuestionInvocation(context.Context, string, string, int) (string, error)
	CompleteAIInvocation(context.Context, string, string, string, []string) error
}
type AIUsageRecorder interface {
	RecordAIUsage(context.Context, string, string, ai.Usage, time.Duration) error
}
type WorkOrderStore interface {
	EventWorkOrders(context.Context, string) (any, error)
	DecideWorkOrder(context.Context, string, string) (json.RawMessage, error)
}
type AdminAuditStore interface {
	StartAdminAudit(context.Context, string, string) (string, error)
	StartRoleAudit(context.Context, string, string, string) (string, error)
	FinishAdminAudit(context.Context, string, int) error
	RecentAdminAudit(context.Context) (any, error)
	RecentEventAdminAudit(context.Context, string) (any, error)
}

type auditResponseWriter struct {
	http.ResponseWriter
	status int
}

func (w *auditResponseWriter) WriteHeader(status int) {
	if w.status != 0 {
		return
	}
	w.status = status
	w.ResponseWriter.WriteHeader(status)
}

func (w *auditResponseWriter) Write(body []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(body)
}

type AssetSectionReader interface {
	ReadAssetSection(context.Context, string, string, url.Values) (any, error)
	RawSQLEvidence(context.Context, string, string, string) (any, error)
}
type SlowLogImporter interface {
	ImportSlowLogs(context.Context, string, string, string) (any, error)
}
type PlanImporter interface {
	ImportSQLPlan(context.Context, string, string, string, json.RawMessage) (any, error)
}
type ScopedPlanImporter interface {
	ImportScopedSQLPlan(context.Context, string, string, string, string, json.RawMessage) (any, error)
}
type AlertRuleStore interface {
	UpdateAlertRule(context.Context, string, storepkg.AlertRulePatch) (any, error)
}
type InspectionConfigStore interface {
	UpdateInspectionTemplate(context.Context, string, storepkg.InspectionTemplatePatch) (any, error)
	UpsertInspectionSchedule(context.Context, storepkg.InspectionScheduleInput) (any, error)
}
type InspectionRunner interface {
	RunInspection(context.Context, string, string, []byte, string) (any, error)
	RetryInspection(context.Context, string, []byte) (any, error)
}
type InspectionReportReader interface {
	InspectionReport(context.Context, string, string) (string, error)
}
type SilenceStore interface {
	CreateSilence(context.Context, storepkg.SilenceInput) (json.RawMessage, error)
	RevokeSilence(context.Context, string) (json.RawMessage, error)
}
type NotificationRetryStore interface {
	RetryNotification(context.Context, string) (bool, error)
}
type TraceStore interface {
	TraceAssets(context.Context, []byte) ([]trace.Asset, error)
	SaveTraceSpans(context.Context, []trace.Span) (int, error)
}

type TraceBatchStore interface {
	SaveTraceBatch(context.Context, []trace.Span, []trace.Span) (int, int, error)
}

type AuthConfig struct {
	MasterKey            []byte
	PasswordHash         string
	Administrator        AdministratorStore
	DockerLocalSetup     bool
	ViewerPasswordHash   string
	ApproverPasswordHash string
	ViewerAssetIDs       []string
	AutoCollect          bool
	CollectEvery         int
	CollectorState       *collectorstate.Tracker
	SecureCookie         bool
	OTLPToken            string
	AI                   *ai.Client
	AIDailyLimit         int
	AIRuntime            *ai.Runtime
	WorkOrderProfiles    map[string]WorkOrderProfile
	ReplicaID            string
	OIDC                 *OIDCProvider
	EmergencyAdmin       bool
	Operations           OperationsConfig
	Observability        ObservabilityConfig
}

type loginAttempt struct {
	count int
	until time.Time
}

func New(store HealthStore, auth ...AuthConfig) http.Handler {
	var credentials *AuthConfig
	if len(auth) > 0 {
		credentials = &auth[0]
		if credentials.AIDailyLimit == 0 {
			credentials.AIDailyLimit = 20
		}
	}
	var attemptsMu sync.Mutex
	var administrator AdministratorStore
	var setupBridge netip.Addr
	if credentials != nil {
		administrator = credentials.Administrator
		if credentials.DockerLocalSetup {
			setupBridge = dockerSetupBridge()
		}
	}
	var storeUnavailableUntil atomic.Int64
	attempts := map[string]loginAttempt{}
	var aiAttemptsMu sync.Mutex
	aiAttempts := map[string]time.Time{}
	liveConnections := make(chan struct{}, 24)
	static, err := fs.Sub(dbsphere.Assets, "public")
	if err != nil {
		panic(err)
	}
	files := http.FileServerFS(static)
	mux := http.NewServeMux()
	if credentials != nil && credentials.OIDC != nil {
		registerOIDC(mux, store, credentials)
	}
	if credentials != nil {
		registerOperations(mux, store, credentials)
		registerGrafana(mux, store, credentials)
		registerLogStreams(mux, store)
	}
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		respond(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		if err := store.Health(r.Context()); err != nil {
			if r.Context().Err() == nil {
				storeUnavailableUntil.Store(time.Now().Add(3 * time.Second).UnixNano())
			}
			w.Header().Set("X-DbSphere-Storage", "unavailable")
			respond(w, http.StatusServiceUnavailable, map[string]string{"status": "unavailable"})
			return
		}
		storeUnavailableUntil.Store(0)
		if credentials != nil && credentials.ReplicaID != "" {
			w.Header().Set("X-DbSphere-Replica", credentials.ReplicaID)
		}
		respond(w, http.StatusOK, map[string]string{"status": "ready", "storage": "postgresql18"})
	})
	mux.HandleFunc("GET /api/version", func(w http.ResponseWriter, _ *http.Request) {
		interval := 60
		if credentials != nil && credentials.CollectEvery > 0 {
			interval = credentials.CollectEvery
		}
		respond(w, http.StatusOK, map[string]any{"backend": "go", "version": dbsphere.Version,
			"collectorEnabled":          credentials != nil && credentials.AutoCollect,
			"collectionIntervalSeconds": interval, "serverTime": time.Now().UTC()})
	})
	mux.HandleFunc("POST /v1/traces", func(w http.ResponseWriter, r *http.Request) {
		ingressAt := time.Now().UTC()
		if credentials == nil || credentials.OTLPToken == "" {
			respond(w, http.StatusNotFound, map[string]string{"error": "Trace intake disabled"})
			return
		}
		authorization := r.Header.Get("Authorization")
		received := strings.TrimPrefix(authorization, "Bearer ")
		if !strings.HasPrefix(authorization, "Bearer ") ||
			len(received) != len(credentials.OTLPToken) ||
			subtle.ConstantTimeCompare([]byte(received), []byte(credentials.OTLPToken)) != 1 {
			respond(w, http.StatusUnauthorized, map[string]string{"error": "Invalid trace token"})
			return
		}
		mediaType, _, mediaErr := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if mediaErr != nil || mediaType != "application/json" {
			respond(w, http.StatusUnsupportedMediaType, map[string]string{"error": "OTLP JSON required"})
			return
		}
		tracesDB, ok := store.(TraceStore)
		if !ok {
			respond(w, http.StatusNotImplemented, map[string]string{"error": "Trace storage unavailable"})
			return
		}
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
		if err != nil {
			respond(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "Trace payload exceeds 1 MiB"})
			return
		}
		assets, err := tracesDB.TraceAssets(r.Context(), credentials.MasterKey)
		if err != nil {
			respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Trace asset mapping unavailable"})
			return
		}
		parsed, err := trace.Decode(body, assets, ingressAt)
		switch {
		case errors.Is(err, trace.ErrTooMany):
			respond(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "Too many spans or scopes"})
			return
		case err != nil:
			respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid OTLP resourceSpans"})
			return
		}
		linkedCandidates := 0
		if batch, ok := tracesDB.(TraceBatchStore); ok {
			_, linkedCandidates, err = batch.SaveTraceBatch(r.Context(), parsed.Spans, parsed.Candidates)
		} else {
			_, err = tracesDB.SaveTraceSpans(r.Context(), parsed.Spans)
		}
		if err != nil {
			respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Trace storage unavailable"})
			return
		}
		rejected := parsed.Rejected - linkedCandidates
		if rejected > 0 {
			respond(w, http.StatusOK, map[string]any{"partialSuccess": map[string]any{
				"rejectedSpans": rejected,
				"errorMessage":  "Invalid or unmapped PostgreSQL spans were discarded"}})
		} else {
			respond(w, http.StatusOK, map[string]any{})
		}
	})
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		if credentials == nil {
			respond(w, http.StatusNotImplemented, map[string]string{"error": "Go API migration in progress"})
			return
		}
		credentials := credentials
		initialSetup := false
		if hash, ok := r.Context().Value(administratorHashKey{}).(string); ok {
			copy := *credentials
			copy.PasswordHash = hash
			credentials = &copy
			initialSetup = hash == ""
		}
		if storeUnavailableUntil.Load() > time.Now().UnixNano() {
			w.Header().Set("X-DbSphere-Storage", "unavailable")
			respond(w, http.StatusServiceUnavailable, map[string]string{"error": "长期存储暂不可用，恢复后请重试"})
			return
		}
		if r.Method != http.MethodGet && r.Header.Get("Origin") != "" {
			origin, err := url.Parse(r.Header.Get("Origin"))
			if err != nil || origin.Host != r.Host || (origin.Scheme != "http" && origin.Scheme != "https") {
				respond(w, http.StatusForbidden, map[string]string{"error": "Origin mismatch"})
				return
			}
		}
		cookie, _ := r.Cookie("dbsphere_session")
		token := ""
		if cookie != nil {
			token = cookie.Value
		}
		var role string
		var loggedIn bool
		adminKey, emergencyUntil, keyErr := requestAdminKey(r, store, credentials, setupBridge)
		if keyErr != nil {
			adminKey = nil
		}
		if adminKey != nil {
			role, loggedIn = security.SessionRole(adminKey, token, time.Now())
		}
		namedDB, _ := store.(accessStore)
		var principal storepkg.AccessAccount
		namedDigest, hasNamedDigest := accessSessionDigest(credentials, token)
		if !loggedIn && namedDB != nil && hasNamedDigest {
			var err error
			principal, err = namedDB.AccessSession(r.Context(), namedDigest, time.Now())
			if err != nil && !errors.Is(err, storepkg.ErrAccessMissing) {
				respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Session storage unavailable"})
				return
			}
			if err == nil && allowedNamedSession(credentials, principal, token) {
				role, loggedIn = principal.Role, true
			} else {
				principal = storepkg.AccessAccount{}
			}
		}
		if !loggedIn && credentials.ViewerPasswordHash != "" {
			viewerKey := security.ViewerSessionKey(credentials.MasterKey, credentials.ViewerPasswordHash)
			role, loggedIn = security.SessionRole(viewerKey, token, time.Now())
			loggedIn = loggedIn && role == "viewer"
		}
		if !loggedIn && credentials.ApproverPasswordHash != "" {
			approverKey := security.ApproverSessionKey(credentials.MasterKey, credentials.ApproverPasswordHash)
			role, loggedIn = security.SessionRole(approverKey, token, time.Now())
			loggedIn = loggedIn && role == "approver"
		}
		if r.Method == http.MethodPost && r.URL.Path == "/api/login" {
			if initialSetup && !localSetupAllowed(r, setupBridge) {
				respond(w, http.StatusForbidden, map[string]string{"error": "请从部署主机的本机地址完成管理员初始化"})
				return
			}
			ip := r.RemoteAddr
			if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
				ip = host
			}
			attemptsMu.Lock()
			attempt := attempts[ip]
			if time.Now().Before(attempt.until) {
				attemptsMu.Unlock()
				respond(w, http.StatusTooManyRequests, map[string]string{"error": "Too many attempts"})
				return
			}
			attemptsMu.Unlock()
			var input struct {
				Username    string `json:"username"`
				Password    string `json:"password"`
				NewPassword string `json:"newPassword"`
			}
			if err := readJSON(w, r, &input); err != nil {
				respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid login request"})
				return
			}
			var loginRole string
			var loginAccount storepkg.AccessAccount
			var err error
			if initialSetup {
				if strings.EqualFold(strings.TrimSpace(input.Username), security.InitialAdministrator) &&
					subtle.ConstantTimeCompare([]byte(input.Password), []byte(security.InitialAdministratorPassword)) == 1 {
					if input.NewPassword == "" {
						respond(w, http.StatusOK, map[string]bool{"authenticated": false, "setupRequired": true})
						return
					}
					if !security.ValidNewAdministratorPassword(input.NewPassword) {
						respond(w, http.StatusBadRequest, map[string]string{"error": "管理员新密码需为 12 至 256 字节"})
						return
					}
					var hash string
					hash, err = administrator.CompleteAdministratorSetup(r.Context(), input.NewPassword)
					if err == nil && hash == "" {
						respond(w, http.StatusConflict, map[string]string{"error": "管理员初始化已完成，请返回登录"})
						return
					}
					loginRole = "admin"
					adminKey = security.AdminSessionKey(credentials.MasterKey, hash)
				}
			} else if input.NewPassword != "" {
				respond(w, http.StatusConflict, map[string]string{"error": "管理员初始化已完成，请返回登录"})
				return
			} else {
				loginConfig := credentials
				if credentials.EmergencyAdmin && adminKey == nil {
					copy := *credentials
					copy.PasswordHash = ""
					loginConfig = &copy
				}
				loginRole, loginAccount, err = authenticateAccessLogin(r.Context(), namedDB, loginConfig, input.Username, input.Password)
			}
			if err != nil {
				respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Session storage unavailable"})
				return
			}
			if loginRole == "" {
				attemptsMu.Lock()
				attempt = attempts[ip]
				attempt.count++
				if attempt.count >= 5 {
					attempt.count = 0
					attempt.until = time.Now().Add(5 * time.Minute)
				}
				attempts[ip] = attempt
				attemptsMu.Unlock()
				if initialSetup {
					if audit, ok := store.(AdminAuditStore); ok {
						if id, err := audit.StartAdminAudit(r.Context(), r.Method, r.URL.Path); err == nil {
							_ = audit.FinishAdminAudit(r.Context(), id, http.StatusUnauthorized)
						}
					}
				}
				respond(w, http.StatusUnauthorized, map[string]string{"error": "Invalid credentials"})
				return
			}
			attemptsMu.Lock()
			delete(attempts, ip)
			attemptsMu.Unlock()
			var session string
			maxAge := 43200
			if loginAccount.ID != "" {
				session, err = issueAccessSession(r.Context(), namedDB, credentials.MasterKey, loginAccount, time.Now())
			} else if loginRole == "viewer" {
				viewerKey := security.ViewerSessionKey(credentials.MasterKey, credentials.ViewerPasswordHash)
				session, err = security.CreateViewerSession(viewerKey, time.Now())
			} else if loginRole == "approver" {
				approverKey := security.ApproverSessionKey(credentials.MasterKey, credentials.ApproverPasswordHash)
				session, err = security.CreateApproverSession(approverKey, time.Now())
			} else if credentials.EmergencyAdmin && !initialSetup {
				maxAge = max(1, int(time.Until(emergencyUntil).Seconds()))
				if err = recordEmergencyLogin(r.Context(), store, credentials.MasterKey); err == nil {
					session, err = security.CreateSession(adminKey, time.Now())
				}
			} else {
				session, err = security.CreateSession(adminKey, time.Now())
			}
			if err != nil {
				respond(w, http.StatusInternalServerError, map[string]string{"error": "Session unavailable"})
				return
			}
			http.SetCookie(w, &http.Cookie{Name: "dbsphere_session", Value: session, Path: "/", MaxAge: maxAge,
				HttpOnly: true, SameSite: http.SameSiteStrictMode, Secure: credentials.SecureCookie})
			loginScope, err := scopedPrincipalIDs(r.Context(), store, credentials, loginAccount, loginRole)
			if err != nil {
				respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Organization scope unavailable"})
				return
			}
			approval := hasOrganizationApprover(r.Context(), namedDB, credentials, loginAccount.OrganizationID)
			respond(w, http.StatusOK, map[string]any{"authenticated": true, "role": loginRole,
				"viewerScoped":     loginScope != nil,
				"username":         loginAccount.Username,
				"organizationId":   loginAccount.OrganizationID,
				"organizationName": loginAccount.OrganizationName,
				"approvalEnabled":  approval,
				"csrf":             security.CSRFToken(credentials.MasterKey, session)})
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/api/session" {
			if initialSetup {
				respond(w, http.StatusOK, map[string]bool{"authenticated": false, "setupRequired": true, "setupLocal": localSetupAllowed(r, setupBridge)})
				return
			}
			var csrf any
			if loggedIn {
				csrf = security.CSRFToken(credentials.MasterKey, token)
			}
			var sessionRole any
			if loggedIn {
				sessionRole = role
			}
			var sessionScope []string
			var err error
			if loggedIn {
				sessionScope, err = scopedPrincipalIDs(r.Context(), store, credentials, principal, role)
				if err != nil {
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Organization scope unavailable"})
					return
				}
			}
			approval := loggedIn && hasOrganizationApprover(r.Context(), namedDB, credentials, principal.OrganizationID)
			respond(w, http.StatusOK, map[string]any{"authenticated": loggedIn, "role": sessionRole,
				"viewerScoped":     sessionScope != nil,
				"username":         principal.Username,
				"organizationId":   principal.OrganizationID,
				"organizationName": principal.OrganizationName,
				"oidcEnabled":      credentials.OIDC != nil,
				"emergencyAdmin":   credentials.EmergencyAdmin,
				"emergencyOpen":    !emergencyUntil.IsZero(),
				"approvalEnabled":  approval,
				"csrf":             csrf})
			return
		}
		if !loggedIn {
			respond(w, http.StatusUnauthorized, map[string]string{"error": "Authentication required"})
			return
		}
		if r.Method != http.MethodGet && subtle.ConstantTimeCompare([]byte(r.Header.Get("X-CSRF-Token")),
			[]byte(security.CSRFToken(credentials.MasterKey, token))) != 1 {
			respond(w, http.StatusForbidden, map[string]string{"error": "CSRF token required"})
			return
		}
		if r.Method == http.MethodPost && r.URL.Path == "/api/logout" {
			if principal.ID != "" {
				if err := namedDB.RevokeAccessSession(r.Context(), namedDigest); err != nil {
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Session storage unavailable"})
					return
				}
			}
			http.SetCookie(w, &http.Cookie{Name: "dbsphere_session", Path: "/", MaxAge: -1,
				HttpOnly: true, SameSite: http.SameSiteStrictMode, Secure: credentials.SecureCookie})
			respond(w, http.StatusOK, map[string]bool{"ok": true})
			return
		}
		dutyView := dutyViewPath.FindStringSubmatch(r.URL.Path)
		changeGovernance := changeGovernancePath.FindStringSubmatch(r.URL.Path)
		restoreDrill := restoreDrillPath.FindStringSubmatch(r.URL.Path)
		serviceReport := serviceReportPath.FindStringSubmatch(r.URL.Path)
		serviceCatalog := serviceCatalogPath.FindStringSubmatch(r.URL.Path)
		postmortem := postmortemPath.FindStringSubmatch(r.URL.Path)
		managedSite := managedSitesPath.FindStringSubmatch(r.URL.Path)
		if role == "viewer" && r.Method != http.MethodGet && dutyView == nil {
			respond(w, http.StatusForbidden, map[string]string{"error": "Read-only account cannot change monitoring data"})
			return
		}
		if role == "approver" && r.Method != http.MethodGet && dutyView == nil &&
			!(r.Method == http.MethodPost && workOrderDecisionPath.MatchString(r.URL.Path)) &&
			!(changeGovernance != nil && changeGovernanceRole(changeGovernance, r.Method, role)) && !restoreDrillDecision(restoreDrill, r.Method) {
			respond(w, http.StatusForbidden, map[string]string{"error": "Approver account can only review work orders"})
			return
		}
		scopeIDs, scopeErr := scopedPrincipalIDs(r.Context(), store, credentials, principal, role)
		if scopeErr != nil {
			respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Organization scope unavailable"})
			return
		}
		if dutyView != nil {
			handleDutyViews(w, r, store, dutyView, principal, role, scopeIDs)
			return
		}
		actor := role
		if principal.ID != "" {
			actor = principal.Username
			r = r.WithContext(storepkg.WithAccessActor(r.Context(), actor))
			if principal.OrganizationID != "" {
				r = r.WithContext(storepkg.WithOrganization(r.Context(), principal.OrganizationID))
			}
		}
		if strings.HasPrefix(r.URL.Path, logAnalysisPath) {
			serveLogAnalysis(w, r, store, role, actor, credentials.MasterKey)
			return
		}
		viewerScope := map[string]bool(nil)
		if scopeIDs != nil {
			r = r.WithContext(storepkg.WithIncidentAssetScope(r.Context(), scopeIDs))
			viewerScope = make(map[string]bool, len(scopeIDs))
			for _, id := range scopeIDs {
				viewerScope[id] = true
			}
			if serviceReport != nil || serviceCatalog != nil || postmortem != nil || managedSite != nil || r.URL.Path == notificationRoutesPath {
				// These handlers enforce their organization, asset, and role constraints.
			} else if changeGovernance != nil {
				if !viewerScope[changeGovernance[1]] {
					respond(w, http.StatusNotFound, map[string]string{"error": "Asset not found"})
					return
				}
			} else if restoreDrill != nil {
				if !viewerScope[restoreDrill[1]] {
					respond(w, http.StatusNotFound, map[string]string{"error": "Asset not found"})
					return
				}
			} else if role == "admin" && principal.OrganizationID != "" {
				if !authorizeOrganizationAdmin(w, r, store, viewerScope) {
					return
				}
			} else if principal.ID != "" || role == "approver" || eventShareReaderPath.MatchString(r.URL.Path) {
				if !authorizeNamedScope(w, r, store, role, viewerScope) {
					return
				}
			} else if !authorizeScopedViewerRead(w, r, store, viewerScope) {
				return
			}
		}
		if r.Method == http.MethodGet && (r.URL.Path == liveOverviewPath || r.URL.Path == liveStreamPath) {
			readLiveObservation(w, r, store, credentials, scopeIDs, liveConnections, role == "admin" && scopeIDs == nil)
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == monitoringOverviewPath {
			readMonitoringOverview(w, r, store, credentials, scopeIDs)
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == liveIntegrationsPath {
			readLiveIntegrations(w, r, credentials.Observability, role == "admin" && principal.OrganizationID == "")
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/api/admin/audit" {
			if role != "admin" {
				respond(w, http.StatusForbidden, map[string]string{"error": "Administrator access required"})
				return
			}
			auditor, ok := store.(AdminAuditStore)
			if !ok {
				respond(w, http.StatusNotImplemented, map[string]string{"error": "Audit unavailable"})
				return
			}
			entries, err := auditor.RecentAdminAudit(r.Context())
			if err != nil {
				respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Audit unavailable"})
				return
			}
			respond(w, http.StatusOK, entries)
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/api/admin/platform" {
			if role != "admin" {
				respond(w, http.StatusForbidden, map[string]string{"error": "Administrator access required"})
				return
			}
			platform, ok := store.(interface {
				PlatformStatus(context.Context) (storepkg.PlatformStatus, error)
			})
			if !ok {
				respond(w, http.StatusNotImplemented, map[string]string{"error": "Platform replica status unavailable"})
				return
			}
			status, err := platform.PlatformStatus(r.Context())
			if err != nil {
				respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Platform replica status unavailable"})
				return
			}
			respond(w, http.StatusOK, status)
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/api/admin/collector" {
			if role != "admin" {
				respond(w, http.StatusForbidden, map[string]string{"error": "Administrator access required"})
				return
			}
			if credentials.CollectorState == nil {
				respond(w, http.StatusNotImplemented, map[string]string{"error": "Collector status unavailable"})
				return
			}
			respond(w, http.StatusOK, credentials.CollectorState.Snapshot(time.Now()))
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/api/admin/collector/hourly-trends" {
			if role != "admin" {
				respond(w, http.StatusForbidden, map[string]string{"error": "需要管理员权限"})
				return
			}
			coverage, ok := store.(interface {
				HourlyTrendCoverage(context.Context) (json.RawMessage, error)
			})
			if !ok {
				respond(w, http.StatusNotImplemented, map[string]string{"error": "小时汇总状态暂不可用"})
				return
			}
			ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
			defer cancel()
			result, err := coverage.HourlyTrendCoverage(ctx)
			if err != nil {
				respond(w, http.StatusServiceUnavailable, map[string]string{"error": "小时汇总状态暂不可用"})
				return
			}
			respond(w, http.StatusOK, result)
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/api/admin/collector/queue" {
			if role != "admin" {
				respond(w, http.StatusForbidden, map[string]string{"error": "需要管理员权限"})
				return
			}
			queue, ok := store.(interface {
				CollectionQueue(context.Context, int) (any, error)
			})
			if !ok || credentials.CollectorState == nil {
				respond(w, http.StatusNotImplemented, map[string]string{"error": "采集队列暂不可用"})
				return
			}
			ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
			defer cancel()
			result, err := queue.CollectionQueue(ctx, credentials.CollectEvery)
			if err != nil {
				respond(w, http.StatusServiceUnavailable, map[string]string{"error": "采集队列暂不可用"})
				return
			}
			respond(w, http.StatusOK, result)
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/api/admin/collector/health" {
			if role != "admin" {
				respond(w, http.StatusForbidden, map[string]string{"error": "需要管理员权限"})
				return
			}
			health, ok := store.(interface {
				CollectionHealth(context.Context, int) (any, error)
			})
			if !ok || credentials.CollectorState == nil {
				respond(w, http.StatusNotImplemented, map[string]string{"error": "采集时延暂不可用"})
				return
			}
			ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
			defer cancel()
			result, err := health.CollectionHealth(ctx, credentials.CollectEvery)
			if err != nil {
				respond(w, http.StatusServiceUnavailable, map[string]string{"error": "采集时延暂不可用"})
				return
			}
			respond(w, http.StatusOK, result)
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/api/admin/collector/coverage" {
			if role != "admin" {
				respond(w, http.StatusForbidden, map[string]string{"error": "需要管理员权限"})
				return
			}
			coverage, ok := store.(interface {
				CollectionCoverage(context.Context, int) (any, error)
			})
			if !ok || credentials.CollectorState == nil {
				respond(w, http.StatusNotImplemented, map[string]string{"error": "采集覆盖暂不可用"})
				return
			}
			ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
			defer cancel()
			status := credentials.CollectorState.Snapshot(time.Now())
			result, err := coverage.CollectionCoverage(ctx, status.IntervalSeconds)
			if err != nil {
				respond(w, http.StatusServiceUnavailable, map[string]string{"error": "采集覆盖暂不可用"})
				return
			}
			respond(w, http.StatusOK, result)
			return
		}
		if r.Method == http.MethodGet {
			if match := eventAuditPath.FindStringSubmatch(r.URL.Path); match != nil {
				if role != "admin" {
					respond(w, http.StatusForbidden, map[string]string{"error": "Administrator access required"})
					return
				}
				auditor, ok := store.(AdminAuditStore)
				if !ok {
					respond(w, http.StatusNotImplemented, map[string]string{"error": "Audit unavailable"})
					return
				}
				entries, err := auditor.RecentEventAdminAudit(r.Context(), match[1])
				if err != nil {
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Audit unavailable"})
					return
				}
				respond(w, http.StatusOK, entries)
				return
			}
		}
		if (role == "admin" || role == "approver" || role == "operator") && (r.Method == http.MethodPost || r.Method == http.MethodPut ||
			r.Method == http.MethodPatch || r.Method == http.MethodDelete) {
			if auditor, ok := store.(AdminAuditStore); ok {
				start, finish := auditor.StartRoleAudit, auditor.FinishAdminAudit
				if signed, ok := store.(signedOrganizationAudit); ok {
					start = func(ctx context.Context, actor, method, path string) (string, error) {
						return signed.StartSignedRoleAudit(ctx, actor, method, path, credentials.MasterKey)
					}
					finish = func(ctx context.Context, id string, status int) error {
						return signed.FinishSignedAdminAudit(ctx, id, status, credentials.MasterKey)
					}
				}
				id, err := start(r.Context(), actor, r.Method, r.URL.Path)
				if err != nil {
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Audit unavailable; operation was not run"})
					return
				}
				tracked := &auditResponseWriter{ResponseWriter: w}
				w = tracked
				defer func() {
					status := tracked.status
					if status == 0 {
						status = http.StatusOK
					}
					auditCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
					defer cancel()
					if err := finish(auditCtx, id, status); err != nil {
						slog.Error("administrator audit completion failed", "auditId", id, "error", err)
					}
				}()
			}
		}
		if changeGovernance != nil {
			handleChangeGovernance(w, r, store, changeGovernance, role, credentials.MasterKey)
			return
		}
		if restoreDrill != nil {
			handleRestoreDrill(w, r.WithContext(storepkg.WithAccessActor(r.Context(), actor)), store, restoreDrill, role)
			return
		}
		if serviceReport != nil {
			interval := credentials.CollectEvery
			if interval == 0 {
				interval = 60
			}
			handleServiceReports(w, r.WithContext(storepkg.WithAccessActor(r.Context(), actor)), store, serviceReport, role, scopeIDs, interval)
			return
		}
		if serviceCatalog != nil {
			handleServiceCatalog(w, r, store, serviceCatalog[1], role, scopeIDs)
			return
		}
		if postmortem != nil {
			handlePostmortem(w, r.WithContext(storepkg.WithAccessActor(r.Context(), actor)), store, postmortem[1], role, scopeIDs)
			return
		}
		if r.URL.Path == notificationRoutesPath {
			handleNotificationRoutes(w, r, store, role)
			return
		}
		if managedSite != nil {
			handleManagedSites(w, r.WithContext(storepkg.WithAccessActor(r.Context(), actor)), store, managedSite[1], role, principal)
			return
		}
		if r.URL.Path == deploymentEntitlementPath {
			handleDeploymentEntitlement(w, r.WithContext(storepkg.WithAccessActor(r.Context(), actor)), store, role)
			return
		}
		if handleAccessDirectory(w, r, namedDB, role, credentials) {
			return
		}
		if handleHistoryTier(w, r, store, role) {
			return
		}
		if handleRecoveryInventory(w, r, store, role) {
			return
		}
		if handleAssetRisk(w, r, store, role) {
			return
		}
		if handleAlertRuleReplay(w, r, store, role) {
			return
		}
		if handleAISettings(w, r, credentials, role) {
			return
		}
		if handleAIUsage(w, r, store, role) {
			return
		}
		if handleAIEntitlement(w, r.WithContext(storepkg.WithAccessActor(r.Context(), actor)), store, role) {
			return
		}
		if handleAIOrganizationPolicy(w, r, store, credentials.AIRuntime, role) {
			return
		}
		if handleAIEvidenceReview(w, r.WithContext(storepkg.WithAccessActor(r.Context(), actor)), store, credentials, role) {
			return
		}
		if handleStatementComparison(w, r, store, role, credentials.MasterKey) {
			return
		}
		if r.URL.Path == "/api/admin/organizations" {
			handleOrganizationDirectory(w, r, store, role)
			return
		}
		if handleOrganizationShares(w, r, store, role, viewerScope) {
			return
		}
		if r.URL.Path == "/api/admin/organization-audit" && r.Method == http.MethodGet {
			handleOrganizationAudit(w, r, store, role, credentials.MasterKey)
			return
		}
		if match := eventHandoffPath.FindStringSubmatch(r.URL.Path); match != nil {
			handleEventHandoff(w, r, namedDB, role, match[1], match[2], principal.ID)
			return
		}
		if match := eventDeliveriesPath.FindStringSubmatch(r.URL.Path); match != nil && r.Method == http.MethodGet {
			deliveryStore, ok := store.(interface {
				EventDeliveries(context.Context, string) (any, error)
			})
			if !ok {
				respond(w, http.StatusNotImplemented, map[string]string{"error": "Event deliveries unavailable"})
				return
			}
			value, err := deliveryStore.EventDeliveries(r.Context(), match[1])
			if err != nil {
				respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Event deliveries unavailable"})
			} else {
				respond(w, http.StatusOK, value)
			}
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/api/access/assets/export" && principal.ID != "" && viewerScope != nil {
			reader, ok := store.(ScopedCollectionReader)
			if !ok {
				respond(w, http.StatusForbidden, map[string]string{"error": "Scoped export unavailable"})
				return
			}
			data, _, err := reader.ReadScopedCollection(r.Context(), "/api/assets", scopeIDs)
			if err == nil {
				data, err = filterScopedCollection("/api/assets", data, viewerScope)
			}
			if err != nil {
				respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Scoped export unavailable"})
				return
			}
			w.Header().Set("Content-Disposition", "attachment; filename=\"dbsphere-scoped-assets.json\"")
			w.Header().Set("Cache-Control", "no-store")
			respond(w, http.StatusOK, data)
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/api/rca/rules" {
			handleRCAPolicy(w, r, store, role, "", "")
			return
		}
		if match := rcaRulePath.FindStringSubmatch(r.URL.Path); match != nil &&
			(r.Method == http.MethodGet || r.Method == http.MethodPatch) {
			handleRCAPolicy(w, r, store, role, match[1], "")
			return
		}
		if match := rcaReplayPath.FindStringSubmatch(r.URL.Path); match != nil && r.Method == http.MethodGet {
			handleRCAPolicy(w, r, store, role, "", match[1])
			return
		}
		if match := eventImpactPath.FindStringSubmatch(r.URL.Path); match != nil &&
			(r.Method == http.MethodGet || r.Method == http.MethodPost) {
			handleIncidentImpact(w, r, store, match[1], scopeIDs)
			return
		}
		if match := eventWorkOrdersPath.FindStringSubmatch(r.URL.Path); match != nil &&
			(r.Method == http.MethodGet || r.Method == http.MethodPost) {
			if role != "admin" && role != "approver" && role != "operator" {
				respond(w, http.StatusForbidden, map[string]string{"error": "Work order access required"})
				return
			}
			orders, ok := store.(WorkOrderStore)
			if !ok {
				respond(w, http.StatusNotImplemented, map[string]string{"error": "Work orders unavailable"})
				return
			}
			if r.Method == http.MethodGet {
				value, err := orders.EventWorkOrders(r.Context(), match[1])
				if err != nil {
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Work orders unavailable"})
					return
				}
				if result, ok := value.(map[string]any); ok {
					result["profiles"] = workProfilesForEvent(r.Context(), store, credentials, match[1])
					result["approvalEnabled"] = workOrderApproverAvailable(r.Context(), store, namedDB, credentials, match[1])
				}
				respond(w, http.StatusOK, value)
				return
			}
			hasApprover := workOrderApproverAvailable(r.Context(), store, namedDB, credentials, match[1])
			if (role != "admin" && role != "operator") || !hasApprover {
				respond(w, http.StatusForbidden, map[string]string{"error": "A separate approver account is required"})
				return
			}
			handleWorkOrder(w, r, store, credentials, match[1], false)
			return
		}
		if match := workOrderPreviewPath.FindStringSubmatch(r.URL.Path); match != nil && r.Method == http.MethodPost {
			if role != "admin" && role != "operator" {
				respond(w, http.StatusForbidden, map[string]string{"error": "Operator access required"})
				return
			}
			handleWorkOrder(w, r, store, credentials, match[1], true)
			return
		}
		if match := workOrderDecisionPath.FindStringSubmatch(r.URL.Path); match != nil && r.Method == http.MethodPost {
			if role != "approver" {
				respond(w, http.StatusForbidden, map[string]string{"error": "Separate approver required"})
				return
			}
			orders, ok := store.(WorkOrderStore)
			if !ok {
				respond(w, http.StatusNotImplemented, map[string]string{"error": "Work orders unavailable"})
				return
			}
			decision := "approved"
			if match[2] == "reject" {
				decision = "rejected"
			}
			order, err := orders.DecideWorkOrder(r.Context(), match[1], decision)
			if errors.Is(err, storepkg.ErrWorkOrderConflict) {
				respond(w, http.StatusConflict, map[string]string{"error": "Work order expired or already decided"})
				return
			}
			if err != nil {
				respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Work order decision unavailable"})
				return
			}
			respond(w, http.StatusOK, map[string]any{"order": order})
			return
		}
		if match := workOrderExecutePath.FindStringSubmatch(r.URL.Path); match != nil && r.Method == http.MethodPost {
			if role != "admin" {
				respond(w, http.StatusForbidden, map[string]string{"error": "Administrator execution required"})
				return
			}
			executeWorkOrder(w, r, store, credentials, match[1])
			return
		}
		if r.Method == http.MethodPost {
			if match := slowLogImportPath.FindStringSubmatch(r.URL.Path); match != nil {
				importer, ok := store.(SlowLogImporter)
				if !ok {
					respond(w, http.StatusNotImplemented, map[string]string{"error": "Slow log import unavailable"})
					return
				}
				var input struct {
					Format  string `json:"format"`
					Content string `json:"content"`
				}
				if readJSONLimit(w, r, &input, 128<<10) != nil || len(input.Content) > 60000 {
					respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid slow log payload"})
					return
				}
				value, err := importer.ImportSlowLogs(r.Context(), match[1], input.Format, input.Content)
				switch {
				case errors.Is(err, storepkg.ErrAssetNotFound):
					respond(w, http.StatusNotFound, map[string]string{"error": "Asset not found"})
				case errors.Is(err, storepkg.ErrInvalidSlowLog):
					respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid slow log import"})
				case err != nil:
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Slow log storage unavailable"})
				default:
					respond(w, http.StatusOK, value)
				}
				return
			}
			if match := assetSectionPath.FindStringSubmatch(r.URL.Path); match != nil && match[2] == "sql-plans" {
				legacy, legacyOK := store.(PlanImporter)
				scoped, scopedOK := store.(ScopedPlanImporter)
				if !scopedOK && !legacyOK {
					respond(w, http.StatusNotImplemented, map[string]string{"error": "SQL plan import unavailable"})
					return
				}
				var input struct {
					QueryID    string          `json:"queryId"`
					Database   string          `json:"database"`
					ObservedAt string          `json:"observedAt"`
					Plan       json.RawMessage `json:"plan"`
				}
				if readJSONLimit(w, r, &input, 128<<10) != nil {
					respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid SQL plan payload"})
					return
				}
				plan := input.Plan
				if len(plan) > 0 && plan[0] == '"' {
					var content string
					if err := json.Unmarshal(plan, &content); err != nil {
						respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid SQL plan text"})
						return
					}
					plan = json.RawMessage(content)
				}
				var value any
				var err error
				switch {
				case scopedOK:
					value, err = scoped.ImportScopedSQLPlan(r.Context(), match[1], input.Database, input.QueryID, input.ObservedAt, plan)
				case input.Database == "":
					value, err = legacy.ImportSQLPlan(r.Context(), match[1], input.QueryID, input.ObservedAt, plan)
				default:
					respond(w, http.StatusNotImplemented, map[string]string{"error": "Database-scoped SQL plan import unavailable"})
					return
				}
				switch {
				case errors.Is(err, storepkg.ErrAssetNotFound):
					respond(w, http.StatusNotFound, map[string]string{"error": "Asset not found"})
				case errors.Is(err, storepkg.ErrInvalidSQLPlan):
					respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid SQL plan"})
				case err != nil:
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "SQL plan storage unavailable"})
				default:
					respond(w, http.StatusCreated, map[string]any{"plan": value})
				}
				return
			}
		}
		if r.Method == http.MethodGet && r.URL.Path == "/api/ai/status" {
			current, err := credentials.activeAI(r.Context())
			if err != nil || current.Client == nil {
				respond(w, http.StatusOK, map[string]any{"enabled": false})
			} else {
				respond(w, http.StatusOK, map[string]any{"enabled": true, "model": current.Client.Model(),
					"dailyLimit": current.Settings.DailyLimit})
			}
			return
		}
		if r.Method == http.MethodPost {
			match := eventAIPath.FindStringSubmatch(r.URL.Path)
			questionMode := false
			if match == nil {
				match = eventAIQuestionPath.FindStringSubmatch(r.URL.Path)
				questionMode = match != nil
			}
			if match != nil {
				if pg, ok := store.(*storepkg.Postgres); ok {
					organization, err := pg.EventOrganization(r.Context(), match[1])
					if errors.Is(err, storepkg.ErrEventNotFound) {
						respond(w, http.StatusNotFound, map[string]string{"error": "Event not found"})
						return
					}
					if err == nil {
						var policy string
						policy, err = pg.AIOrganizationPolicy(r.Context(), organization)
						if err == nil && policy != "" {
							respond(w, http.StatusConflict, map[string]string{"error": "此组织的模型分析请从事件证据助手提交"})
							return
						}
					}
					if err != nil {
						respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Model policy unavailable"})
						return
					}
				}
				current, err := credentials.eventAI(r.Context(), store, match[1])
				if err != nil || current.Client == nil {
					respond(w, http.StatusNotImplemented, map[string]string{"error": "AI model is not configured"})
					return
				}
				aiStore, ok := store.(EventAIStore)
				if !ok {
					respond(w, http.StatusNotImplemented, map[string]string{"error": "AI evidence unavailable"})
					return
				}
				var question string
				if questionMode {
					var input struct {
						Question string `json:"question"`
					}
					if readJSONLimit(w, r, &input, 2048) != nil ||
						len([]rune(strings.TrimSpace(input.Question))) < 5 ||
						len([]rune(input.Question)) > 400 || strings.ContainsAny(input.Question, "\x00\r") {
						respond(w, http.StatusBadRequest, map[string]string{"error": "Question must be 5–400 characters"})
						return
					}
					question = input.Question
				}
				prompt, ids, err := aiStore.EventAIEvidence(r.Context(), match[1])
				if errors.Is(err, storepkg.ErrEventNotFound) {
					respond(w, http.StatusNotFound, map[string]string{"error": "Event not found"})
					return
				}
				if err != nil {
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "AI evidence unavailable"})
					return
				}
				aiAttemptsMu.Lock()
				last := aiAttempts[match[1]]
				if time.Since(last) < 30*time.Second {
					aiAttemptsMu.Unlock()
					respond(w, http.StatusTooManyRequests, map[string]string{"error": "Please wait before requesting another AI summary"})
					return
				}
				aiAttempts[match[1]] = time.Now()
				aiAttemptsMu.Unlock()
				var invocationID string
				if questionMode {
					invocationID, err = aiStore.ReserveAIQuestionInvocation(r.Context(), match[1],
						current.Client.Model(), current.Settings.DailyLimit)
				} else {
					invocationID, err = aiStore.ReserveAIInvocation(r.Context(), match[1],
						current.Client.Model(), current.Settings.DailyLimit)
				}
				if errors.Is(err, storepkg.ErrAIBudgetExceeded) {
					respond(w, http.StatusTooManyRequests, map[string]string{"error": "Daily AI analysis limit reached; rule-based diagnosis remains available"})
					return
				}
				if err != nil {
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "AI budget audit unavailable"})
					return
				}
				var result ai.Result
				var modelErr error
				started := time.Now()
				if questionMode {
					result, modelErr = current.Client.Answer(r.Context(), prompt, question, ids)
				} else {
					result, modelErr = current.Client.Analyze(r.Context(), prompt, ids)
				}
				status := "success"
				cited := result.EvidenceIDs
				if modelErr != nil {
					status, cited = "failed", nil
				}
				auditCtx, auditCancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer auditCancel()
				if err := aiStore.CompleteAIInvocation(auditCtx, match[1], invocationID, status, cited); err != nil {
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "AI audit unavailable"})
					return
				}
				if recorder, ok := store.(AIUsageRecorder); ok {
					_ = recorder.RecordAIUsage(auditCtx, match[1], invocationID, result.Usage, time.Since(started))
				}
				if modelErr != nil {
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "AI analysis unavailable; rule-based diagnosis remains available"})
					return
				}
				respond(w, http.StatusOK, map[string]any{"result": result})
				return
			}
		}
		if r.Method == http.MethodPatch {
			if match := inspectionTemplatePath.FindStringSubmatch(r.URL.Path); match != nil {
				configDB, ok := store.(InspectionConfigStore)
				if !ok {
					respond(w, http.StatusNotImplemented, map[string]string{"error": "Inspection configuration unavailable"})
					return
				}
				var patch storepkg.InspectionTemplatePatch
				if readJSON(w, r, &patch) != nil {
					respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid inspection thresholds"})
					return
				}
				value, err := configDB.UpdateInspectionTemplate(r.Context(), match[1], patch)
				switch {
				case errors.Is(err, storepkg.ErrInspectionTemplateNotFound):
					respond(w, http.StatusNotFound, map[string]string{"error": "Inspection template not found"})
				case errors.Is(err, storepkg.ErrInvalidInspection):
					respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid inspection thresholds"})
				case err != nil:
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Inspection template storage unavailable"})
				default:
					respond(w, http.StatusOK, value)
				}
				return
			}
			if match := alertRulePath.FindStringSubmatch(r.URL.Path); match != nil {
				rulesDB, ok := store.(AlertRuleStore)
				if !ok {
					respond(w, http.StatusNotImplemented, map[string]string{"error": "Alert rule updates unavailable"})
					return
				}
				var patch storepkg.AlertRulePatch
				if readJSON(w, r, &patch) != nil {
					respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid alert rule update"})
					return
				}
				value, err := rulesDB.UpdateAlertRule(r.Context(), match[1], patch)
				switch {
				case errors.Is(err, storepkg.ErrAlertRuleNotFound):
					respond(w, http.StatusNotFound, map[string]string{"error": "Alert rule not found"})
				case errors.Is(err, storepkg.ErrAlertRuleUnsupported):
					respond(w, http.StatusNotImplemented, map[string]string{"error": "This alert rule is not yet supported by Go"})
				case errors.Is(err, storepkg.ErrInvalidAlertRule):
					respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid alert rule update"})
				case err != nil:
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Alert rule storage unavailable"})
				default:
					respond(w, http.StatusOK, value)
				}
				return
			}
		}
		if r.Method == http.MethodPut && r.URL.Path == "/api/inspection-schedules" {
			configDB, ok := store.(InspectionConfigStore)
			if !ok {
				respond(w, http.StatusNotImplemented, map[string]string{"error": "Inspection scheduling unavailable"})
				return
			}
			var input storepkg.InspectionScheduleInput
			if readJSON(w, r, &input) != nil ||
				!assetPath.MatchString("/api/assets/"+input.AssetID) ||
				!inspectionTemplatePath.MatchString("/api/inspection-templates/"+input.TemplateID) {
				respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid inspection schedule"})
				return
			}
			value, err := configDB.UpsertInspectionSchedule(r.Context(), input)
			switch {
			case errors.Is(err, storepkg.ErrInspectionScheduleReference):
				respond(w, http.StatusNotFound, map[string]string{"error": "Inspection asset or template not found"})
			case errors.Is(err, storepkg.ErrInvalidInspection):
				respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid inspection schedule"})
			case err != nil:
				respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Inspection schedule storage unavailable"})
			default:
				respond(w, http.StatusOK, value)
			}
			return
		}
		if r.Method == http.MethodPost && r.URL.Path == "/api/inspections/run" {
			runner, ok := store.(InspectionRunner)
			if !ok {
				respond(w, http.StatusNotImplemented, map[string]string{"error": "Inspection execution unavailable"})
				return
			}
			var input struct {
				AssetID    string `json:"assetId"`
				TemplateID string `json:"templateId"`
			}
			if readJSON(w, r, &input) != nil ||
				!assetPath.MatchString("/api/assets/"+input.AssetID) ||
				!inspectionTemplatePath.MatchString("/api/inspection-templates/"+input.TemplateID) {
				respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid inspection request"})
				return
			}
			value, err := runner.RunInspection(r.Context(), input.AssetID, input.TemplateID, credentials.MasterKey, "")
			switch {
			case errors.Is(err, storepkg.ErrInspectionScheduleReference):
				respond(w, http.StatusNotFound, map[string]string{"error": "Inspection asset or template not found"})
			case errors.Is(err, storepkg.ErrInvalidInspection):
				respond(w, http.StatusBadRequest, map[string]string{"error": "Inspection template does not match asset"})
			case err != nil:
				respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Inspection execution unavailable"})
			default:
				respond(w, http.StatusCreated, value)
			}
			return
		}
		if r.Method == http.MethodPost {
			if match := inspectionRetryPath.FindStringSubmatch(r.URL.Path); match != nil {
				runner, ok := store.(InspectionRunner)
				if !ok {
					respond(w, http.StatusNotImplemented, map[string]string{"error": "Inspection retry unavailable"})
					return
				}
				value, err := runner.RetryInspection(r.Context(), match[1], credentials.MasterKey)
				switch {
				case errors.Is(err, storepkg.ErrInspectionTemplateNotFound):
					respond(w, http.StatusNotFound, map[string]string{"error": "Inspection run not found"})
				case err != nil:
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Inspection retry unavailable"})
				default:
					respond(w, http.StatusCreated, value)
				}
				return
			}
		}
		if r.Method == http.MethodGet {
			if match := inspectionReportPath.FindStringSubmatch(r.URL.Path); match != nil {
				format := r.URL.Query().Get("format")
				if format == "" {
					format = "md"
				}
				if format != "md" && format != "html" {
					respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid report format"})
					return
				}
				reports, ok := store.(InspectionReportReader)
				if !ok {
					respond(w, http.StatusNotImplemented, map[string]string{"error": "Inspection reports unavailable"})
					return
				}
				body, err := reports.InspectionReport(r.Context(), match[1], format)
				if errors.Is(err, storepkg.ErrInspectionTemplateNotFound) {
					respond(w, http.StatusNotFound, map[string]string{"error": "Inspection run not found"})
					return
				}
				if err != nil {
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Inspection report unavailable"})
					return
				}
				contentType := "text/markdown; charset=utf-8"
				if format == "html" {
					contentType = "text/html; charset=utf-8"
				}
				w.Header().Set("Content-Type", contentType)
				w.Header().Set("Content-Disposition", "attachment; filename=\"dbsphere-inspection-"+match[1]+"."+format+"\"")
				w.Header().Set("Cache-Control", "no-store")
				_, _ = w.Write([]byte(body))
				return
			}
		}
		if silencesDB, ok := store.(SilenceStore); ok {
			if r.Method == http.MethodPost && r.URL.Path == "/api/silences" {
				var input storepkg.SilenceInput
				if readJSON(w, r, &input) != nil {
					respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid silence window"})
					return
				}
				value, err := silencesDB.CreateSilence(r.Context(), input)
				switch {
				case errors.Is(err, storepkg.ErrInvalidSilence):
					respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid silence window"})
				case errors.Is(err, storepkg.ErrSilenceReference):
					respond(w, http.StatusBadRequest, map[string]string{"error": "Silence asset or rule not found"})
				case err != nil:
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Silence storage unavailable"})
				default:
					respond(w, http.StatusCreated, map[string]any{"silence": value})
				}
				return
			}
			if r.Method == http.MethodDelete {
				if match := silencePath.FindStringSubmatch(r.URL.Path); match != nil {
					value, err := silencesDB.RevokeSilence(r.Context(), match[1])
					if errors.Is(err, storepkg.ErrSilenceNotFound) {
						respond(w, http.StatusNotFound, map[string]string{"error": "Silence not found or already revoked"})
					} else if err != nil {
						respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Silence storage unavailable"})
					} else {
						respond(w, http.StatusOK, map[string]any{"silence": value})
					}
					return
				}
			}
		}
		if r.Method == http.MethodPost {
			if match := eventDeliveryRetryPath.FindStringSubmatch(r.URL.Path); match != nil {
				if role != "admin" && role != "operator" {
					respond(w, http.StatusForbidden, map[string]string{"error": "Operator access required"})
					return
				}
				retry, ok := store.(interface {
					RetryEventNotification(context.Context, string, string) (bool, error)
				})
				if !ok {
					respond(w, http.StatusNotImplemented, map[string]string{"error": "Notification retry unavailable"})
					return
				}
				queued, err := retry.RetryEventNotification(r.Context(), match[1], match[2])
				if err != nil {
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Notification storage unavailable"})
				} else if !queued {
					respond(w, http.StatusNotFound, map[string]string{"error": "Failed notification not found in this event"})
				} else {
					respond(w, http.StatusOK, map[string]bool{"ok": true})
				}
				return
			}
			if match := notificationRetryPath.FindStringSubmatch(r.URL.Path); match != nil {
				retryDB, ok := store.(NotificationRetryStore)
				if !ok {
					respond(w, http.StatusNotImplemented, map[string]string{"error": "Notification retry unavailable"})
					return
				}
				retried, err := retryDB.RetryNotification(r.Context(), match[1])
				if err != nil {
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Notification storage unavailable"})
				} else if !retried {
					respond(w, http.StatusNotFound, map[string]string{"error": "Failed notification not found"})
				} else {
					respond(w, http.StatusOK, map[string]bool{"ok": true})
				}
				return
			}
		}
		if handleAssetImport(w, r, store, role, credentials.MasterKey) {
			return
		}
		if assetsDB, ok := store.(AssetStore); ok {
			if r.Method == http.MethodPost && r.URL.Path == "/api/assets" {
				var input assets.Input
				if readJSON(w, r, &input) != nil || input.Validate() != nil {
					respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid asset fields"})
					return
				}
				asset, err := assetsDB.CreateAsset(r.Context(), input, credentials.MasterKey)
				if errors.Is(err, storepkg.ErrEntitlementCapacity) {
					respondExpansionDenied(w)
					return
				}
				if errors.Is(err, storepkg.ErrAccessInput) {
					respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid asset organization"})
					return
				}
				if err != nil {
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Asset storage unavailable"})
					return
				}
				respond(w, http.StatusCreated, map[string]any{"asset": asset})
				return
			}
			if match := assetPath.FindStringSubmatch(r.URL.Path); match != nil {
				id := match[1]
				switch r.Method {
				case http.MethodGet:
					asset, err := assetsDB.AssetByID(r.Context(), id)
					if err != nil {
						respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Asset storage unavailable"})
						return
					}
					if asset == nil {
						respond(w, http.StatusNotFound, map[string]string{"error": "Asset not found"})
						return
					}
					respond(w, http.StatusOK, map[string]any{"asset": asset})
					return
				case http.MethodPatch:
					var input assets.Input
					if readJSON(w, r, &input) != nil || input.Validate() != nil {
						respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid asset fields"})
						return
					}
					asset, err := assetsDB.UpdateAsset(r.Context(), id, input, credentials.MasterKey)
					if err != nil {
						respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Asset storage unavailable"})
						return
					}
					if asset == nil {
						respond(w, http.StatusNotFound, map[string]string{"error": "Asset not found"})
						return
					}
					respond(w, http.StatusOK, map[string]any{"asset": asset})
					return
				case http.MethodDelete:
					deleted, err := assetsDB.DeleteAsset(r.Context(), id)
					if err != nil {
						respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Asset storage unavailable"})
						return
					}
					if !deleted {
						respond(w, http.StatusNotFound, map[string]string{"error": "Asset not found"})
						return
					}
					respond(w, http.StatusOK, map[string]bool{"ok": true})
					return
				}
			}
		}
		if match := routingPath.FindStringSubmatch(r.URL.Path); match != nil &&
			(r.Method == http.MethodGet || r.Method == http.MethodPatch) {
			handleRouting(w, r, store, match[1], credentials.MasterKey)
			return
		}
		if match := assetSectionPath.FindStringSubmatch(r.URL.Path); r.Method == http.MethodPost && match != nil && match[2] == "changes" {
			addAssetChange(w, r, store, match[1])
			return
		}
		if match := assetSectionPath.FindStringSubmatch(r.URL.Path); r.Method == http.MethodPost && match != nil && match[2] == "wait-captures" {
			runWaitCapture(w, r, store, match[1], credentials.MasterKey)
			return
		}
		if checker, ok := store.(AssetChecker); ok && r.Method == http.MethodPost {
			if match := assetCheckPath.FindStringSubmatch(r.URL.Path); match != nil {
				result, err := checker.CheckAsset(r.Context(), match[1], credentials.MasterKey)
				if err == storepkg.ErrAssetNotFound {
					respond(w, http.StatusNotFound, map[string]string{"error": "Asset not found"})
					return
				}
				if err == storepkg.ErrCollectionUnavailable {
					respond(w, http.StatusNotImplemented, map[string]string{"error": "Cross-layer Go collection is still in development"})
					return
				}
				if err != nil {
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Asset collection unavailable"})
					return
				}
				respond(w, http.StatusOK, map[string]any{"result": result})
				return
			}
		}
		if eventsDB, ok := store.(EventStore); ok {
			if r.Method == http.MethodGet {
				if match := eventReportPath.FindStringSubmatch(r.URL.Path); match != nil {
					format := r.URL.Query().Get("format")
					if format == "" {
						format = "md"
					}
					if format != "md" && format != "html" {
						respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid report format"})
						return
					}
					reports, ok := store.(EventReportReader)
					if !ok {
						respond(w, http.StatusNotImplemented, map[string]string{"error": "Event reports unavailable"})
						return
					}
					body, err := reports.EventReport(r.Context(), match[1], format)
					if errors.Is(err, storepkg.ErrEventNotFound) {
						respond(w, http.StatusNotFound, map[string]string{"error": "Event not found"})
						return
					}
					if err != nil {
						respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Event report unavailable"})
						return
					}
					contentType := "text/markdown; charset=utf-8"
					if format == "html" {
						contentType = "text/html; charset=utf-8"
					}
					w.Header().Set("Content-Type", contentType)
					w.Header().Set("Content-Disposition", "attachment; filename=\"dbsphere-event-"+match[1]+"."+format+"\"")
					w.Header().Set("Cache-Control", "no-store")
					_, _ = w.Write([]byte(body))
					return
				}
				if match := eventPath.FindStringSubmatch(r.URL.Path); match != nil {
					value, err := eventsDB.EventByID(r.Context(), match[1])
					if err != nil {
						respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Event data unavailable"})
						return
					}
					if value == nil {
						respond(w, http.StatusNotFound, map[string]string{"error": "Event not found"})
						return
					}
					respond(w, http.StatusOK, value)
					return
				}
				if match := rawSamplePath.FindStringSubmatch(r.URL.Path); match != nil {
					value, err := eventsDB.RawSample(r.Context(), match[1], match[2])
					if err != nil {
						respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Sample data unavailable"})
						return
					}
					if value == nil {
						respond(w, http.StatusNotFound, map[string]string{"error": "Sample not found"})
						return
					}
					if r.URL.Query().Get("download") == "1" {
						w.Header().Set("Content-Disposition", `attachment; filename="dbsphere-sample-`+match[2]+`.json"`)
					}
					respond(w, http.StatusOK, value)
					return
				}
				if match := rawTracePath.FindStringSubmatch(r.URL.Path); match != nil {
					value, err := eventsDB.RawTrace(r.Context(), match[1], match[2])
					if err != nil {
						respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Trace data unavailable"})
						return
					}
					if value == nil {
						respond(w, http.StatusNotFound, map[string]string{"error": "Trace not found"})
						return
					}
					respond(w, http.StatusOK, value)
					return
				}
			}
			if r.Method == http.MethodPost {
				if match := eventResponsePath.FindStringSubmatch(r.URL.Path); match != nil {
					writer, ok := store.(EventResponseStore)
					if !ok {
						respond(w, http.StatusNotImplemented, map[string]string{"error": "Event response unavailable"})
						return
					}
					var input struct {
						Phase    string `json:"phase"`
						Note     string `json:"note"`
						SampleID string `json:"sampleId"`
					}
					if readJSON(w, r, &input) != nil {
						respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid event response"})
						return
					}
					err := writer.RecordEventResponse(r.Context(), match[1], input.Phase, input.Note, input.SampleID)
					switch {
					case errors.Is(err, storepkg.ErrInvalidEventResponse):
						respond(w, http.StatusBadRequest, map[string]string{"error": "Valid phase and note are required"})
					case errors.Is(err, storepkg.ErrEventNotFound):
						respond(w, http.StatusNotFound, map[string]string{"error": "Event not found"})
					case errors.Is(err, storepkg.ErrRecoveryNotVerified):
						respond(w, http.StatusConflict, map[string]string{"error": "Recovery requires a successful sample after event resolution"})
					case err != nil:
						respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Event response storage unavailable"})
					default:
						respond(w, http.StatusOK, map[string]bool{"ok": true})
					}
					return
				}
				if match := eventDecisionPath.FindStringSubmatch(r.URL.Path); match != nil {
					var input struct {
						Code     string `json:"code"`
						Decision string `json:"decision"`
						Reason   string `json:"reason"`
					}
					if readJSON(w, r, &input) != nil {
						respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid RCA decision"})
						return
					}
					err := eventsDB.RecordRCADecision(r.Context(), match[1], input.Code, input.Decision, input.Reason)
					if errors.Is(err, storepkg.ErrInvalidRCADecision) {
						respond(w, http.StatusBadRequest, map[string]string{"error": "Valid candidate, decision and reason are required"})
						return
					}
					if errors.Is(err, storepkg.ErrEventNotFound) {
						respond(w, http.StatusNotFound, map[string]string{"error": "Event not found"})
						return
					}
					if err != nil {
						respond(w, http.StatusServiceUnavailable, map[string]string{"error": "RCA decision unavailable"})
						return
					}
					respond(w, http.StatusOK, map[string]bool{"ok": true})
					return
				}
				if match := eventAckPath.FindStringSubmatch(r.URL.Path); match != nil {
					value, err := eventsDB.AcknowledgeEvent(r.Context(), match[1])
					if err != nil {
						respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Event update unavailable"})
						return
					}
					if value == nil {
						respond(w, http.StatusNotFound, map[string]string{"error": "Event not found"})
						return
					}
					respond(w, http.StatusOK, value)
					return
				}
			}
		}
		if sections, ok := store.(AssetSectionReader); ok && r.Method == http.MethodGet {
			if match := rawSQLPath.FindStringSubmatch(r.URL.Path); match != nil {
				if role != "admin" {
					respond(w, http.StatusForbidden, map[string]string{"error": "SQL evidence requires administrator access"})
					return
				}
				w.Header().Set("Cache-Control", "no-store")
				value, err := sections.RawSQLEvidence(r.Context(), match[1], match[2], match[3])
				if err != nil {
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "SQL evidence unavailable"})
					return
				}
				if value == nil {
					respond(w, http.StatusNotFound, map[string]string{"error": "SQL evidence not found"})
					return
				}
				respond(w, http.StatusOK, value)
				return
			}
			if match := assetSectionPath.FindStringSubmatch(r.URL.Path); match != nil {
				if assetsDB, ok := store.(AssetStore); ok {
					asset, err := assetsDB.AssetByID(r.Context(), match[1])
					if err != nil {
						respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Asset storage unavailable"})
						return
					}
					if asset == nil {
						respond(w, http.StatusNotFound, map[string]string{"error": "Asset not found"})
						return
					}
				}
				value, err := sections.ReadAssetSection(r.Context(), match[1], match[2], r.URL.Query())
				if errors.Is(err, storepkg.ErrWaitCaptureNotFound) {
					respond(w, http.StatusNotFound, map[string]string{"error": "未找到该资产的短时采样"})
					return
				}
				if err == storepkg.ErrInvalidRange {
					respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid monitoring time range"})
					return
				}
				if err != nil {
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Asset detail unavailable"})
					return
				}
				respond(w, http.StatusOK, value)
				return
			}
		}
		if r.Method == http.MethodGet {
			if r.URL.Path == "/api/monitoring/fleet" {
				var ids []string
				if viewerScope != nil {
					ids = scopeIDs
				}
				stale := 0
				if credentials != nil && credentials.AutoCollect {
					stale = 120
					if credentials.CollectEvery > 0 {
						stale = 2 * credentials.CollectEvery
					}
				}
				readMonitoringFleet(w, r, store, ids, stale)
				return
			}
			if r.URL.Path == "/api/monitoring/series" {
				readMonitoringSeries(w, r, store, viewerScope)
				return
			}
			if r.URL.Path == "/api/assets/page" {
				pager, ok := store.(AssetPager)
				if !ok {
					respond(w, http.StatusNotImplemented, map[string]string{"error": "Asset pagination unavailable"})
					return
				}
				options := storepkg.AssetPageQuery{Search: r.URL.Query().Get("q"),
					Runtime: r.URL.Query().Get("runtime"), Cursor: r.URL.Query().Get("cursor"), Limit: 50}
				if raw := r.URL.Query().Get("limit"); raw != "" {
					var err error
					options.Limit, err = strconv.Atoi(raw)
					if err != nil {
						respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid asset page query"})
						return
					}
				}
				var scopedIDs []string
				if viewerScope != nil {
					scopedIDs = scopeIDs
				}
				page, err := pager.AssetPage(r.Context(), options, scopedIDs)
				if errors.Is(err, storepkg.ErrInvalidAssetPage) {
					respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid asset page query"})
					return
				}
				if err != nil {
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Asset page unavailable"})
					return
				}
				respond(w, http.StatusOK, page)
				return
			}
			if r.URL.Path == "/api/events/overview" {
				reader, ok := store.(EventOverviewReader)
				if !ok {
					respond(w, http.StatusNotImplemented, map[string]string{"error": "Event overview unavailable"})
					return
				}
				var scopedIDs []string
				if viewerScope != nil {
					scopedIDs = scopeIDs
				}
				value, err := reader.EventOverview(r.Context(), scopedIDs)
				if err != nil {
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Event overview unavailable"})
					return
				}
				respond(w, http.StatusOK, value)
				return
			}
			if r.URL.Path == "/api/events/page" {
				pager, ok := store.(EventPager)
				if !ok {
					respond(w, http.StatusNotImplemented, map[string]string{"error": "Event pagination unavailable"})
					return
				}
				options := storepkg.EventPageQuery{Status: r.URL.Query().Get("status"),
					Search: r.URL.Query().Get("q"), Cursor: r.URL.Query().Get("cursor"), Limit: 50}
				if raw := r.URL.Query().Get("limit"); raw != "" {
					var err error
					options.Limit, err = strconv.Atoi(raw)
					if err != nil {
						respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid event page query"})
						return
					}
				}
				var scopedIDs []string
				if viewerScope != nil {
					scopedIDs = scopeIDs
				}
				page, err := pager.EventPage(r.Context(), options, scopedIDs)
				if errors.Is(err, storepkg.ErrInvalidEventPage) {
					respond(w, http.StatusBadRequest, map[string]string{"error": "Invalid event page query"})
					return
				}
				if err != nil {
					respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Event page unavailable"})
					return
				}
				respond(w, http.StatusOK, page)
				return
			}
			if reader, ok := store.(CollectionReader); ok {
				var value any
				var found bool
				var err error
				if viewerScope != nil && scopedCollectionKeys[r.URL.Path] != "" {
					scopedReader, supported := store.(ScopedCollectionReader)
					if !supported {
						respond(w, http.StatusForbidden, map[string]string{"error": "Scoped collection unavailable"})
						return
					}
					value, found, err = scopedReader.ReadScopedCollection(r.Context(), r.URL.Path, scopeIDs)
				} else {
					value, found, err = reader.ReadCollection(r.Context(), r.URL.Path)
				}
				if found {
					if err != nil {
						respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Monitoring data unavailable"})
						return
					}
					if viewerScope != nil && scopedCollectionKeys[r.URL.Path] != "" {
						value, err = filterScopedCollection(r.URL.Path, value, viewerScope)
						if err != nil {
							respond(w, http.StatusForbidden, map[string]string{"error": "Scoped collection unavailable"})
							return
						}
					}
					respond(w, http.StatusOK, value)
					return
				}
			}
		}
		respond(w, http.StatusNotImplemented, map[string]string{"error": "Go API migration in progress"})
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if r.URL.Path != "/" && r.URL.Path != "/index.html" && r.URL.Path != "/app.js" &&
			r.URL.Path != "/observability.js" &&
			r.URL.Path != "/monitoring.js" && r.URL.Path != "/live.js" && r.URL.Path != "/live.css" && r.URL.Path != "/theme.js" &&
			r.URL.Path != "/wallboard.js" && r.URL.Path != "/wallboard.css" && r.URL.Path != "/grafana-return.js" &&
			r.URL.Path != "/log-analysis.js" && r.URL.Path != "/log-analysis.css" &&
			r.URL.Path != "/overview.js" && r.URL.Path != "/overview.css" &&
			r.URL.Path != "/container-storage.js" && r.URL.Path != "/container-storage.css" &&
			r.URL.Path != "/change-governance.js" && r.URL.Path != "/restore-drill.js" && r.URL.Path != "/service-operations.js" && r.URL.Path != "/managed-sites.js" &&
			r.URL.Path != "/styles.css" && r.URL.Path != "/freshness.css" && r.URL.Path != "/console.css" && r.URL.Path != "/favicon.svg" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		files.ServeHTTP(w, r)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		path := r.URL.Path
		isGrafana := credentials != nil && credentials.Observability.GrafanaURL != nil &&
			(path == grafanaPrefix || strings.HasPrefix(path, grafanaPrefix+"/"))
		if !isGrafana {
			w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'")
		}
		if r.Method == http.MethodGet {
			if match := rawSamplePath.FindStringSubmatch(path); match != nil {
				w.Header().Add("Vary", "Accept")
				if r.URL.Query().Get("download") != "1" && strings.Contains(r.Header.Get("Accept"), "text/html") {
					w.Header().Set("Cache-Control", "no-store")
					http.Redirect(w, r, "/#sample?asset="+match[1]+"&sample="+match[2], http.StatusSeeOther)
					return
				}
			}
		}
		if administrator != nil && path != "/api/version" && (strings.HasPrefix(path, "/api/") || path == "/metrics" || path == "/v1/traces" || isGrafana && path != grafanaReturnPath) {
			hash, err := administrator.CurrentAdminPasswordHash(r.Context())
			if err != nil {
				w.Header().Set("X-DbSphere-Storage", "unavailable")
				respond(w, http.StatusServiceUnavailable, map[string]string{"error": "长期存储暂不可用，恢复后请重试"})
				return
			}
			setupRequest := (path == "/api/session" && r.Method == http.MethodGet) || (path == "/api/login" && r.Method == http.MethodPost)
			if hash == "" && !setupRequest {
				respond(w, http.StatusUnauthorized, map[string]string{"error": "请先完成管理员初始化"})
				return
			}
			r = r.WithContext(context.WithValue(r.Context(), administratorHashKey{}, hash))
		}
		mux.ServeHTTP(w, r)
	})
}

func readJSON(w http.ResponseWriter, r *http.Request, value any) error {
	return readJSONLimit(w, r, value, 65536)
}

func readJSONLimit(w http.ResponseWriter, r *http.Request, value any, limit int64) error {
	if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		return io.ErrUnexpectedEOF
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, limit))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err != nil {
		return err
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return io.ErrUnexpectedEOF
	}
	return nil
}

func respond(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
