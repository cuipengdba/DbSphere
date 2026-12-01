package ai

import (
	"encoding/json"
	"time"

	"github.com/cuipengdba/dbsphere/internal/security"
)

const ReviewPromptVersion = "event-review-v2"

type OrganizationPolicy struct {
	Settings
	SendTimestamps bool `json:"sendTimestamps"`
	SendMetrics    bool `json:"sendMetrics"`
	SendPlan       bool `json:"sendPlan"`
	SendQuestion   bool `json:"sendQuestion"`
	SendRunbooks   bool `json:"sendRunbooks"`
	Concurrency    int  `json:"concurrency"`
	QueueSize      int  `json:"queueSize"`
	DailyTokens    int  `json:"dailyTokens"`
}

func (r *Runtime) OpenOrganizationPolicy(raw string) (OrganizationPolicy, ActiveSettings, error) {
	active := ActiveSettings{Revision: revision(raw), Overridden: raw != ""}
	if raw == "" {
		return OrganizationPolicy{}, active, nil
	}
	plain, err := security.Decrypt(r.key, raw)
	if err != nil {
		return OrganizationPolicy{}, active, err
	}
	var policy OrganizationPolicy
	if err := json.Unmarshal([]byte(plain), &policy); err != nil {
		return OrganizationPolicy{}, active, err
	}
	active.Settings = policy.Settings
	if policy.Enabled {
		active.Client, err = r.newClient(policy.Settings)
		active.Invalid = err != nil
	}
	return policy, active, err
}

func (r *Runtime) SealOrganizationPolicy(prior OrganizationPolicy, policy OrganizationPolicy, keepKey bool) (string, error) {
	if !modelOrganizationID.MatchString(policy.OrganizationID) || policy.AutoSummary ||
		policy.Concurrency < 1 || policy.Concurrency > 16 || policy.QueueSize < 1 || policy.QueueSize > 100 ||
		policy.DailyTokens < 1024 || policy.DailyTokens > 100000000 {
		return "", ErrInvalidConfiguration
	}
	settings, err := proposedSettings(ActiveSettings{Settings: prior.Settings}, policy.Settings, keepKey)
	if err != nil {
		return "", err
	}
	if _, err := r.newClient(settings); err != nil {
		return "", err
	}
	policy.Settings = settings
	wire, err := json.Marshal(policy)
	if err != nil {
		return "", err
	}
	return security.Encrypt(r.key, string(wire))
}

func (s ActiveSettings) CloseIdleConnections() {
	if s.Client != nil {
		s.Client.http.CloseIdleConnections()
	}
}

func (p OrganizationPolicy) ProjectEvidence(sources []ReviewSource) []ReviewSource {
	result := append([]ReviewSource{}, sources...)
	for i := range result {
		item := &result[i]
		item.SampleID = ""
		if !p.SendTimestamps {
			item.At = time.Time{}
		}
		if !p.SendMetrics {
			item.Signals = nil
		}
		if !p.SendPlan {
			item.PlanDiff = nil
		}
	}
	return result
}
