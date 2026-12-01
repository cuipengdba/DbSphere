package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/cuipengdba/dbsphere/internal/ai"
	storepkg "github.com/cuipengdba/dbsphere/internal/store"
)

var eventReviewPath = regexp.MustCompile("^/api/events/(" + accessUUID + ")/ai-evidence-review$")

type aiEvidenceReviewStore interface {
	PrepareAIEvidenceReview(context.Context, string) (storepkg.EvidenceReviewContext, error)
	ReserveAIEvidenceReview(context.Context, string, string, int) (string, error)
	CompleteAIEvidenceReview(context.Context, string, string, string, int, int, *ai.EvidenceReview) error
}
type aiEvidenceUsageRecorder interface {
	RecordAIEvidenceUsage(context.Context, string, string, ai.Usage, time.Duration) error
}

func handleAIEvidenceReview(w http.ResponseWriter, r *http.Request, db HealthStore, auth *AuthConfig, role string) bool {
	match := eventReviewPath.FindStringSubmatch(r.URL.Path)
	if match == nil {
		return false
	}
	if r.Method != http.MethodGet && (r.Method != http.MethodPost || (role != "admin" && role != "operator")) {
		respond(w, http.StatusForbidden, map[string]string{"error": "Evidence review requires an assigned operator"})
		return true
	}
	store, ok := db.(aiEvidenceReviewStore)
	if !ok {
		respond(w, http.StatusNotImplemented, map[string]string{"error": "Evidence review unavailable"})
		return true
	}
	eventID := match[1]
	topic := r.URL.Query().Get("topic")
	if topic == "" {
		topic = "event"
	}
	if ai.ReviewTopics[topic] == "" {
		respond(w, http.StatusBadRequest, map[string]string{"error": "未知的审核专题"})
		return true
	}
	packet, err := store.PrepareAIEvidenceReview(r.Context(), eventID)
	switch {
	case errors.Is(err, storepkg.ErrEventNotFound):
		respond(w, http.StatusNotFound, map[string]string{"error": "Event not found"})
		return true
	case err != nil:
		respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Evidence storage unavailable"})
		return true
	}
	current, modelStateErr := auth.eventAI(r.Context(), db, eventID)
	sourcePacket := packet.Sources
	enterpriseStatus := ""
	var policy ai.OrganizationPolicy
	var enterpriseStore *storepkg.Postgres
	var policyOrganization, policyRevision string
	var references []ai.RunbookReference
	if pg, ok := db.(*storepkg.Postgres); ok && auth.AIRuntime != nil {
		organization, scopeErr := pg.EventOrganization(r.Context(), eventID)
		if scopeErr == nil {
			var raw string
			raw, scopeErr = pg.AIOrganizationPolicy(r.Context(), organization)
			if scopeErr == nil && raw != "" {
				configuredPolicy, state, policyErr := auth.AIRuntime.OpenOrganizationPolicy(raw)
				defer state.CloseIdleConnections()
				policy, enterpriseStore, policyOrganization, policyRevision = configuredPolicy, pg, organization, raw
				current, modelStateErr = state, policyErr
				sourcePacket = policy.ProjectEvidence(packet.Sources)
				if policy.SendRunbooks {
					reference, err := pg.AIRunbook(r.Context(), organization, topic)
					scopeErr = err
					if reference.Excerpt != "" {
						references = append(references, reference)
					}
				}
				if !policy.SendQuestion {
					enterpriseStatus = "question_disabled"
				}
				license, licenseErr := pg.AIEntitlementStatus(r.Context())
				if licenseErr != nil || license.Status != "active" {
					current.Client = nil
					enterpriseStatus = "license_unavailable"
				}
			}
		}
		if scopeErr != nil {
			current.Client, modelStateErr = nil, scopeErr
		}
	}
	wire, err := json.Marshal(sourcePacket)
	if err != nil {
		respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Evidence packet unavailable"})
		return true
	}
	if current.Settings.DailyLimit == 0 {
		current.Settings.DailyLimit = auth.AIDailyLimit
	}
	referenceWire, _ := json.Marshal(references)
	identity := sha256.Sum256([]byte(eventID + "\n" + topic + "\n" + current.Revision + "\n" + string(wire) + "\n" + string(referenceWire)))
	preview := hex.EncodeToString(identity[:])
	var input struct {
		Preview  string `json:"preview"`
		Question string `json:"question"`
	}
	if r.Method == http.MethodPost && r.ContentLength != 0 {
		if readJSONLimit(w, r, &input, 4096) != nil || utf8.RuneCountInString(input.Question) > 400 || strings.ContainsAny(input.Question, "\x00\r") {
			respond(w, http.StatusBadRequest, map[string]string{"error": "请检查证据预览与核查问题，问题最多 400 字"})
			return true
		}
		if (enterpriseStore != nil || input.Preview != "" || input.Question != "") && input.Preview != preview {
			respond(w, http.StatusConflict, map[string]string{"error": "证据或模型配置已更新，请刷新送审预览"})
			return true
		}
	}
	if r.Method == http.MethodPost && r.ContentLength == 0 && enterpriseStore != nil {
		respond(w, http.StatusConflict, map[string]string{"error": "请先预览送审资料"})
		return true
	}
	inputSize := len(wire)
	if len(references) != 0 {
		inputSize += len(referenceWire)
	}
	reply := map[string]any{"eventId": eventID, "assetId": packet.AssetID, "sources": packet.Sources,
		"result": packet.Fallback, "inputBytes": inputSize, "maxInputBytes": ai.MaxReviewBytes, "dailyLimit": current.Settings.DailyLimit,
		"preview": preview, "endpointModel": current.Settings.Model, "sendSources": sourcePacket,
		"canSendQuestion": enterpriseStatus != "question_disabled", "enterprise": enterpriseStore != nil, "runbooks": references}
	reply["canRequest"] = current.Client != nil && len(sourcePacket) > 0 && inputSize <= ai.MaxReviewBytes && (role == "admin" || role == "operator")
	switch {
	case len(packet.Sources) == 0 || inputSize > ai.MaxReviewBytes:
		reply["status"] = "insufficient"
	case modelStateErr != nil || current.Invalid:
		reply["status"] = "model_unavailable"
	case enterpriseStatus == "license_unavailable":
		reply["status"] = enterpriseStatus
	case current.Client == nil:
		reply["status"] = "no_model"
	case r.Method == http.MethodGet && packet.Latest != nil && (packet.Latest.Topic == topic || topic == "event" && packet.Latest.Topic == ""):
		reply["status"] = "model_saved"
		reply["result"] = packet.Latest
	case r.Method == http.MethodGet:
		reply["status"] = "ready"
	default:
		question := strings.TrimSpace(input.Question)
		if enterpriseStatus == "question_disabled" && question != "" {
			reply["status"] = enterpriseStatus
			respond(w, http.StatusOK, reply)
			return true
		}
		var queueTokens int
		if enterpriseStore != nil {
			reserved := inputSize*2 + len(question)*6 + 2048 + ai.MaxReviewOutputTokens
			queueID, status := enterAIEvidenceQueue(r.Context(), enterpriseStore, policyOrganization, policyRevision, policy, reserved)
			if status != "" {
				reply["status"] = status
				respond(w, http.StatusOK, reply)
				return true
			}
			defer func() {
				ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
				defer cancel()
				if err := enterpriseStore.EndAIReview(ctx, policyOrganization, queueID, &queueTokens); err != nil {
					slog.Warn("enterprise AI queue completion failed", "error", err)
				}
			}()
		}
		invocation, err := store.ReserveAIEvidenceReview(r.Context(), eventID, current.Client.Model(), current.Settings.DailyLimit)
		if errors.Is(err, storepkg.ErrAIBudgetExceeded) {
			reply["status"] = "budget_exhausted"
			respond(w, http.StatusOK, reply)
			return true
		}
		if err != nil {
			respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Evidence review audit unavailable"})
			return true
		}
		started := time.Now()
		modelTopic := ""
		if enterpriseStore != nil {
			modelTopic = topic
		}
		review, modelErr := current.Client.ReviewEvidenceTopic(r.Context(), sourcePacket, question, modelTopic, references)
		queueTokens = review.Usage.TotalTokens
		if modelErr != nil && queueTokens == 0 {
			queueTokens = (inputSize+len(question)+3)/4 + ai.MaxReviewOutputTokens
		}
		reason := ""
		var accepted *ai.EvidenceReview
		switch {
		case errors.Is(modelErr, ai.ErrInvalidEvidence):
			reason = "invalid_citations"
		case modelErr != nil:
			reason = "model_unavailable"
		default:
			accepted = &review
		}
		ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
		defer cancel()
		if err := store.CompleteAIEvidenceReview(ctx, eventID, invocation, reason, len(packet.Sources), inputSize+len(question), accepted); err != nil {
			respond(w, http.StatusServiceUnavailable, map[string]string{"error": "Evidence review audit unavailable"})
			return true
		}
		if recorder, ok := store.(aiEvidenceUsageRecorder); ok {
			_ = recorder.RecordAIEvidenceUsage(ctx, eventID, invocation, review.Usage, time.Since(started))
		}
		if accepted != nil {
			reply["status"] = "model"
			reply["result"] = review
		} else {
			reply["status"] = reason
		}
		reply["invocationId"] = invocation
	}
	respond(w, http.StatusOK, reply)
	return true
}
