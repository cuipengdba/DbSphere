package ai

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestAIConfigurationRequiresExplicitRemoteOptIn(t *testing.T) {
	if client, err := New(Config{}); err != nil || client != nil {
		t.Fatal("AI should be disabled by default")
	}
	for _, cfg := range []Config{
		{URL: "http://example.com/v1/chat/completions", Model: "test", AllowRemote: true},
		{URL: "https://example.com/v1/chat/completions", Model: "test"},
		{URL: "http://127.0.0.1:8080/v1/chat/completions", Model: ""},
		{URL: "http://127.0.0.1:8080/v1/other", Model: "test"},
	} {
		if _, err := New(cfg); !errors.Is(err, ErrInvalidConfiguration) {
			t.Fatalf("unsafe AI config accepted: %+v", cfg)
		}
	}
	if client, err := New(Config{URL: "https://example.com/v1/chat/completions",
		Model: "test", AllowRemote: true}); err != nil || client == nil {
		t.Fatal("explicit HTTPS AI endpoint was rejected")
	}
}

func TestAIRejectsInventedEvidenceAndKeepsProviderSecretOutOfResult(t *testing.T) {
	content := `{"summary":"数据库连接异常，需继续确认。","evidenceIds":["evidence-1"],"uncertainty":"缺少主机指标。","suggestedChecks":["检查 Pod 状态"]}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer test-secret" {
			t.Error("AI request did not use configured endpoint and token")
		}
		var input struct {
			Model    string `json:"model"`
			Messages []struct {
				Content string `json:"content"`
			} `json:"messages"`
		}
		if json.NewDecoder(r.Body).Decode(&input) != nil || input.Model != "test-model" ||
			len(input.Messages) != 2 || !strings.Contains(input.Messages[1].Content, "evidence-1") {
			t.Error("AI received an invalid evidence packet")
		}
		_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"stop","message":{"content":` +
			strconvQuote(content) + `}}]}`))
	}))
	defer server.Close()
	client, err := New(Config{URL: server.URL + "/v1/chat/completions", Model: "test-model",
		APIKey: "test-secret"})
	if err != nil {
		t.Fatal(err)
	}
	result, err := client.Analyze(context.Background(), "事件证据 evidence-1", []string{"evidence-1"})
	if err != nil || result.Model != "test-model" || len(result.EvidenceIDs) != 1 || result.Usage.TotalTokens < 1 ||
		strings.Contains(result.Summary, "test-secret") {
		t.Fatalf("valid AI result rejected or secret leaked: %+v %v", result, err)
	}
	_, err = client.Analyze(context.Background(), "事件证据 evidence-1", []string{"other-evidence"})
	if !errors.Is(err, ErrInvalidEvidence) {
		t.Fatalf("invented AI evidence was accepted: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err = client.Analyze(ctx, "事件证据 evidence-1", []string{"evidence-1"})
	if !errors.Is(err, ErrUnavailable) {
		t.Fatalf("cancelled AI call did not fail without affecting rule diagnosis: %v", err)
	}
}

func strconvQuote(value string) string {
	encoded, _ := json.Marshal(value)
	return string(encoded)
}

func TestAIProviderTimeout(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(50 * time.Millisecond)
		_, _ = w.Write([]byte(`{"choices":[]}`))
	}))
	defer server.Close()
	client, err := New(Config{URL: server.URL + "/v1/chat/completions", Model: "test"})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	_, err = client.Analyze(ctx, "evidence-1", []string{"evidence-1"})
	if !errors.Is(err, ErrUnavailable) {
		t.Fatalf("AI timeout did not fail safely: %v", err)
	}
}

type emptyAISettingsStore struct{}

func (emptyAISettingsStore) ReadAISettings(context.Context) (string, error) { return "", nil }
func (emptyAISettingsStore) CompareAISettings(context.Context, string, string) (bool, error) {
	return false, nil
}

func TestAIAllowsTokenLimitedResponseOnlyForConnectivity(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"length","message":{"content":"OK"}}]}`))
	}))
	defer server.Close()
	endpoint := server.URL + "/v1/chat/completions"
	runtime, err := NewRuntime(emptyAISettingsStore{}, nil, Settings{}, false, "")
	if err != nil {
		t.Fatal(err)
	}
	state, err := runtime.Current(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	settings := Settings{Enabled: true, Endpoint: endpoint, Model: "test", Mode: "local", DailyLimit: 2, ReviewSeconds: 10}
	if err := runtime.Probe(context.Background(), state.Revision, settings, false); err != nil {
		t.Fatalf("connectivity probe rejected a valid token-limited reply: %v", err)
	}
	client, err := New(Config{URL: endpoint, Model: "test"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.Analyze(context.Background(), "evidence-1", []string{"evidence-1"}); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("analysis accepted an incomplete reply: %v", err)
	}
}

func TestAIQuestionUsesBoundedEvidenceAndChecksCitations(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Messages []struct {
				Content string `json:"content"`
			} `json:"messages"`
		}
		if json.NewDecoder(r.Body).Decode(&input) != nil || len(input.Messages) != 2 ||
			!strings.Contains(input.Messages[1].Content, "证据-1") ||
			!strings.Contains(input.Messages[1].Content, "哪些信号缺失") {
			t.Error("question was not grounded in the same evidence packet")
		}
		_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"stop","message":{"content":"{\"summary\":\"目前缺少节点证据。\",\"evidenceIds\":[\"证据-1\"],\"uncertainty\":\"节点指标未接入。\",\"suggestedChecks\":[\"检查节点状态\"]}"}}]}`))
	}))
	defer server.Close()
	client, err := New(Config{URL: server.URL + "/v1/chat/completions", Model: "test"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.Answer(context.Background(), "证据-1", "哪些信号缺失？", []string{"证据-1"}); err != nil {
		t.Fatal(err)
	}
	for _, question := range []string{"太短", strings.Repeat("问", 401)} {
		if _, err := client.Answer(context.Background(), "证据-1", question, []string{"证据-1"}); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("invalid question accepted: %q", question)
		}
	}
}
