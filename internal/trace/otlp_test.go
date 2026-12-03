package trace

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestDecodeConnectionStagesRequireUniqueDatabaseAndDropSessionIdentity(t *testing.T) {
	now := time.Now().UTC()
	payload := fmt.Sprintf(`{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"checkout"}}]},
		"scopeSpans":[{"spans":[{"traceId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","spanId":"1111111111111111","kind":3,
		"startTimeUnixNano":%d,"endTimeUnixNano":%d,"status":{"code":2},"attributes":[
		{"key":"db.system.name","value":{"stringValue":"postgresql"}},
		{"key":"server.address","value":{"stringValue":"pooler"}},
		{"key":"server.port","value":{"intValue":"6432"}},
		{"key":"db.namespace","value":{"stringValue":"orders"}},
		{"key":"dbsphere.endpoint","value":{"stringValue":"checkout"}},
		{"key":"dbsphere.connection.phase","value":{"stringValue":"connect"}},
		{"key":"dbsphere.connection.outcome","value":{"stringValue":"timeout"}},
		{"key":"dbsphere.pg.backend_pid","value":{"intValue":"271"}},
		{"key":"dbsphere.pg.query_id","value":{"intValue":"42"}}]}]}]}]}`,
		now.Add(-time.Second).UnixNano(), now.UnixNano())
	asset := Asset{ID: "a", Host: "pg", Port: 5432, Database: "orders", PoolerHost: "pooler", PoolerPort: 6432}
	result, err := Decode([]byte(payload), []Asset{asset}, now)
	if err != nil || len(result.Spans) != 1 {
		t.Fatalf("valid timeout dropped: %+v %v", result, err)
	}
	span := result.Spans[0]
	if span.Kind != "pg_connect_timeout" || span.Endpoint != "checkout" || span.Route != "pgbouncer" || span.BackendPID != 0 || span.QueryID != "" {
		t.Fatalf("wrong pre-session evidence: %+v", span)
	}
	missingDB := strings.Replace(payload, `"stringValue":"orders"`, `"stringValue":""`, 1)
	duplicate := asset
	duplicate.ID = "b"
	for _, tc := range []struct {
		payload string
		assets  []Asset
	}{
		{missingDB, []Asset{asset}},
		{payload, []Asset{asset, duplicate}},
	} {
		result, err := Decode([]byte(tc.payload), tc.assets, now)
		if err != nil || len(result.Spans) != 0 || len(result.Candidates) != 0 || result.Rejected != 1 {
			t.Fatalf("unverified target accepted: %+v %v", result, err)
		}
	}
	unsafeEndpoint := strings.Replace(payload, `"key":"dbsphere.endpoint","value":{"stringValue":"checkout"`,
		`"key":"dbsphere.endpoint","value":{"stringValue":"/checkout?token=private"`, 1)
	result, err = Decode([]byte(unsafeEndpoint), []Asset{asset}, now)
	if err != nil || len(result.Spans) != 1 || result.Spans[0].Endpoint != "" {
		t.Fatalf("raw endpoint was accepted: %+v %v", result, err)
	}
}

func TestDecodeTraceTransportAndVersionWithMappedDatabase(t *testing.T) {
	now := time.Now().UTC()
	payload := fmt.Sprintf(`{"resourceSpans":[{"resource":{"attributes":[
		{"key":"service.name","value":{"stringValue":"orders"}},
		{"key":"service.version","value":{"stringValue":"1.2.3"}}
	]},"scopeSpans":[{"spans":[
		{"traceId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","spanId":"1111111111111111","kind":2,
		 "startTimeUnixNano":%[1]d,"endTimeUnixNano":%[2]d,"attributes":[
		 {"key":"http.request.method","value":{"stringValue":"GET"}},
		 {"key":"url.full","value":{"stringValue":"https://private.example/orders"}}]},
		{"traceId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","spanId":"2222222222222222","parentSpanId":"1111111111111111","kind":3,
		 "startTimeUnixNano":%[1]d,"endTimeUnixNano":%[2]d,"attributes":[
		 {"key":"rpc.system.name","value":{"stringValue":"grpc"}}]},
		{"traceId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","spanId":"3333333333333333","parentSpanId":"2222222222222222","kind":5,
		 "startTimeUnixNano":%[1]d,"endTimeUnixNano":%[2]d,"attributes":[
		 {"key":"messaging.system","value":{"stringValue":"kafka"}},
		 {"key":"messaging.destination.name","value":{"stringValue":"private-orders-topic"}}]},
		{"traceId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","spanId":"4444444444444444","parentSpanId":"3333333333333333","kind":3,
		 "startTimeUnixNano":%[1]d,"endTimeUnixNano":%[2]d,"attributes":[
		 {"key":"db.system","value":{"stringValue":"postgresql"}},
		 {"key":"server.address","value":{"stringValue":"pg"}},
		 {"key":"db.namespace","value":{"stringValue":"orders"}}]}]}]}]}`, now.Add(-time.Second).UnixNano(), now.UnixNano())
	result, err := Decode([]byte(payload), []Asset{{ID: "orders", Host: "pg", Port: 5432, Database: "orders"}}, now)
	if err != nil || len(result.Spans) != 4 || result.Rejected != 0 {
		t.Fatalf("transport chain: %+v %v", result, err)
	}
	expected := []string{"http", "grpc", "messaging", "database"}
	for index, span := range result.Spans {
		if span.Transport != expected[index] || span.ServiceVersion != "1.2.3" || span.AssetID != "orders" {
			t.Fatalf("wrong span classification: %+v", span)
		}
	}
	if result.Spans[2].MessageSystem != "kafka" {
		t.Fatalf("missing messaging system: %+v", result.Spans[2])
	}
	encoded, err := json.Marshal(result.Spans)
	if err != nil || strings.Contains(string(encoded), "private") {
		t.Fatalf("sensitive attributes escaped decoding: %s %v", encoded, err)
	}
}

func TestDecodeMapsDatabaseSpansWithoutCrossAssetLeak(t *testing.T) {
	now := time.Now().UTC()
	start := now.Add(-time.Second).UnixNano()
	end := now.UnixNano()
	attr := func(key, value string) map[string]any {
		return map[string]any{"key": key, "value": map[string]string{"stringValue": value}}
	}
	trace := "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	parent := "1111111111111111"
	makeDB := func(id, address string) map[string]any {
		return map[string]any{"traceId": trace, "spanId": id, "parentSpanId": parent,
			"kind": 3, "startTimeUnixNano": start, "endTimeUnixNano": end,
			"attributes": []any{attr("db.system.name", "postgresql"),
				attr("server.address", address), attr("server.port", "5432"),
				attr("db.namespace", "orders"), attr("db.statement", "SELECT secret")}}
	}
	body, _ := json.Marshal(map[string]any{"resourceSpans": []any{map[string]any{
		"resource": map[string]any{"attributes": []any{attr("service.name", "checkout")}},
		"scopeSpans": []any{map[string]any{"spans": []any{
			map[string]any{"traceId": trace, "spanId": parent, "startTimeUnixNano": start,
				"endTimeUnixNano": end, "name": "GET /secret", "attributes": []any{attr("http.url", "https://secret")}},
			makeDB("2222222222222222", "pg-a"), makeDB("3333333333333333", "pg-b")}}}}}})
	result, err := Decode(body, []Asset{{ID: "asset-a", Host: "pg-a", Port: 5432, Database: "orders"},
		{ID: "asset-b", Host: "pg-b", Port: 5432, Database: "orders"}}, now)
	if err != nil || result.Received != 3 || result.Rejected != 0 || len(result.Spans) != 4 {
		t.Fatalf("OTLP mapping failed: %+v %v", result, err)
	}
	for _, span := range result.Spans {
		if span.Kind == "postgresql_client" &&
			((span.SpanID == "2222222222222222" && span.AssetID != "asset-a") ||
				(span.SpanID == "3333333333333333" && span.AssetID != "asset-b")) {
			t.Fatalf("DB span crossed asset boundary: %+v", span)
		}
		encoded, _ := json.Marshal(span)
		if string(encoded) == "" || strings.Contains(string(encoded), "secret") {
			t.Fatalf("unallowlisted attribute persisted: %s", encoded)
		}
	}
}

func TestRedisTraceRequiresMatchingEngineAndLogicalDatabase(t *testing.T) {
	now := time.Now().UTC()
	payload := fmt.Sprintf(`{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"inventory"}}]},
		"scopeSpans":[{"spans":[{"traceId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","spanId":"1111111111111111","kind":3,
		"startTimeUnixNano":%d,"endTimeUnixNano":%d,"attributes":[
		{"key":"db.system.name","value":{"stringValue":"redis"}},
		{"key":"server.address","value":{"stringValue":"cache"}},
		{"key":"db.query.text","value":{"stringValue":"GET private-customer-key"}}]}]}]}]}`, now.Add(-time.Second).UnixNano(), now.UnixNano())
	assets := []Asset{{ID: "postgres", Host: "cache", Port: 6379, Database: "0"},
		{ID: "other-db", Engine: "redis", Host: "cache", Port: 6379, Database: "1"},
		{ID: "redis", Engine: "redis", Host: "cache", Port: 6379, Database: "0"}}
	result, err := Decode([]byte(payload), assets, now)
	if err != nil || len(result.Spans) != 1 || result.Spans[0].AssetID != "redis" || result.Spans[0].Kind != "redis_client" {
		t.Fatalf("unexpected Redis association: %+v %v", result, err)
	}
	encoded, err := json.Marshal(result)
	if err != nil || strings.Contains(string(encoded), "private-customer-key") {
		t.Fatalf("unexpected Redis attribute storage: %s %v", encoded, err)
	}
	duplicate := assets[2]
	duplicate.ID = "duplicate"
	result, err = Decode([]byte(payload), append(assets, duplicate), now)
	if err != nil || len(result.Spans) != 0 || result.Rejected != 1 {
		t.Fatalf("ambiguous Redis identity accepted: %+v %v", result, err)
	}
}

func TestDecodeKeepsOnlyValidDeclaredSamplingAndReceiveTime(t *testing.T) {
	now := time.Now().UTC()
	for _, tc := range []struct {
		name  string
		value any
		want  float64
	}{
		{"double value", map[string]any{"doubleValue": 0.25}, 0.25},
		{"string value", map[string]any{"stringValue": "0.01"}, 0.01},
		{"zero", map[string]any{"doubleValue": 0}, 0},
		{"over one", map[string]any{"stringValue": "1.1"}, 0},
		{"nonfinite", map[string]any{"stringValue": "NaN"}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body, _ := json.Marshal(map[string]any{"resourceSpans": []any{map[string]any{
				"resource": map[string]any{"attributes": []any{
					map[string]any{"key": "service.name", "value": map[string]any{"stringValue": "checkout"}},
					map[string]any{"key": "dbsphere.trace.sampling_probability", "value": tc.value},
				}},
				"scopeSpans": []any{map[string]any{"spans": []any{map[string]any{
					"traceId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "spanId": "1111111111111111",
					"kind": 3, "startTimeUnixNano": now.Add(-2 * time.Second).UnixNano(),
					"endTimeUnixNano": now.Add(-time.Second).UnixNano(),
					"attributes": []any{
						map[string]any{"key": "db.system.name", "value": map[string]any{"stringValue": "postgresql"}},
						map[string]any{"key": "server.address", "value": map[string]any{"stringValue": "pg.internal"}},
						map[string]any{"key": "db.statement", "value": map[string]any{"stringValue": "SELECT private_data"}},
					},
				}}}}}}})
			result, err := Decode(body, []Asset{{ID: "asset", Host: "pg.internal", Port: 5432}}, now)
			if err != nil || len(result.Spans) != 1 || !result.Spans[0].ReceivedAt.Equal(now) {
				t.Fatalf("declared sampling or receive time was lost: %+v %v", result, err)
			}
			probability := result.Spans[0].SamplingProbability
			if (tc.want == 0 && probability != nil) ||
				(tc.want > 0 && (probability == nil || *probability != tc.want)) {
				t.Fatalf("invalid declared sampling probability: %v", probability)
			}
			encoded, _ := json.Marshal(result.Spans[0])
			if strings.Contains(string(encoded), "private_data") {
				t.Fatalf("OTLP attribute leaked into stored span: %s", encoded)
			}
		})
	}
}

func TestDecodeMapsOnlyUniquePgBouncerEndpointWithDatabaseIdentity(t *testing.T) {
	now := time.Now().UTC()
	attr := func(key, value string) map[string]any {
		return map[string]any{"key": key, "value": map[string]string{"stringValue": value}}
	}
	build := func(address, database string) []byte {
		port := "6432"
		if address == "pg.internal" {
			port = "5432"
		}
		attributes := []any{attr("db.system.name", "postgresql"),
			attr("server.address", address), attr("server.port", port)}
		if database != "" {
			attributes = append(attributes, attr("db.namespace", database))
		}
		body, _ := json.Marshal(map[string]any{"resourceSpans": []any{map[string]any{
			"resource": map[string]any{"attributes": []any{attr("service.name", "checkout")}},
			"scopeSpans": []any{map[string]any{"spans": []any{map[string]any{
				"traceId": "abababababababababababababababab", "spanId": "1111111111111111",
				"kind": 3, "startTimeUnixNano": now.Add(-time.Second).UnixNano(),
				"endTimeUnixNano": now.UnixNano(), "attributes": attributes,
			}}}}}}})
		return body
	}
	asset := Asset{ID: "orders", Host: "pg.internal", Port: 5432, Database: "orders",
		PoolerHost: "pool.internal", PoolerPort: 6432}
	separate := asset
	separate.PoolerHost = "pool-app.internal"
	for _, tc := range []struct {
		name, address, database string
		assets                  []Asset
		wantRoute               string
	}{
		{"unique pooler", "pool.internal", "orders", []Asset{asset}, "pgbouncer"},
		{"missing database", "pool.internal", "", []Asset{asset}, ""},
		{"wrong database", "pool.internal", "other", []Asset{asset}, ""},
		{"ambiguous pooler", "pool.internal", "orders", []Asset{asset,
			{ID: "other", Host: "pg-other.internal", Port: 5432, Database: "orders",
				PoolerHost: "pool.internal", PoolerPort: 6432}}, ""},
		{"separate application endpoint", "pool-app.internal", "orders", []Asset{separate}, "pgbouncer"},
		{"management endpoint is not an application route", "pool.internal", "orders", []Asset{separate}, ""},
		{"direct endpoint", "pg.internal", "orders", []Asset{asset}, "direct"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result, err := Decode(build(tc.address, tc.database), tc.assets, now)
			if err != nil {
				t.Fatal(err)
			}
			if tc.wantRoute == "" {
				if len(result.Spans) != 0 || result.Rejected != 1 {
					t.Fatalf("ambiguous or unqualified pooler span accepted: %+v", result)
				}
				return
			}
			if len(result.Spans) != 1 || result.Spans[0].AssetID != asset.ID ||
				result.Spans[0].Route != tc.wantRoute {
				t.Fatalf("incorrect PostgreSQL route: %+v", result)
			}
		})
	}
}

func TestDecodeOnlyAllowsCompleteBoundedKubernetesResourceIdentityOnDBSpan(t *testing.T) {
	now := time.Now().UTC()
	attr := func(key, value string) map[string]any {
		return map[string]any{"key": key, "value": map[string]string{"stringValue": value}}
	}
	for _, tc := range []struct {
		name, namespace, pod, uid string
		wantIdentity              bool
	}{
		{"complete", "apps", "checkout-0", "pod-uid-1", true},
		{"missing uid", "apps", "checkout-0", "", false},
		{"invalid namespace", "../apps", "checkout-0", "pod-uid-1", false},
		{"oversized uid", "apps", "checkout-0", strings.Repeat("a", 129), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body, _ := json.Marshal(map[string]any{"resourceSpans": []any{map[string]any{
				"resource": map[string]any{"attributes": []any{attr("service.name", "checkout"),
					attr("k8s.namespace.name", tc.namespace), attr("k8s.pod.name", tc.pod),
					attr("k8s.pod.uid", tc.uid), attr("process.command_line", "private-secret")}},
				"scopeSpans": []any{map[string]any{"spans": []any{
					map[string]any{"traceId": "cccccccccccccccccccccccccccccccc", "spanId": "1111111111111111",
						"startTimeUnixNano": now.Add(-time.Second).UnixNano(), "endTimeUnixNano": now.UnixNano()},
					map[string]any{"traceId": "cccccccccccccccccccccccccccccccc", "spanId": "2222222222222222",
						"parentSpanId": "1111111111111111", "kind": 3,
						"startTimeUnixNano": now.Add(-time.Second).UnixNano(), "endTimeUnixNano": now.UnixNano(),
						"attributes": []any{attr("db.system.name", "postgresql"),
							attr("server.address", "pg.internal"), attr("db.namespace", "orders")}},
				}}}}}})
			result, err := Decode(body, []Asset{{ID: "asset", Host: "pg.internal", Port: 5432,
				Database: "orders"}}, now)
			if err != nil || len(result.Spans) != 2 {
				t.Fatalf("basic Trace was lost with Kubernetes metadata: %+v %v", result, err)
			}
			for _, span := range result.Spans {
				if span.Kind == "service" && span.AppPodUID != "" {
					t.Fatalf("unmapped parent carried application Pod identity: %+v", span)
				}
				if span.Kind == "postgresql_client" &&
					((span.AppPodUID != "") != tc.wantIdentity ||
						(tc.wantIdentity && (span.AppPodNamespace != tc.namespace || span.AppPodName != tc.pod))) {
					t.Fatalf("Kubernetes identity was accepted or discarded incorrectly: %+v", span)
				}
				encoded, _ := json.Marshal(span)
				if strings.Contains(string(encoded), "private-secret") {
					t.Fatalf("unallowlisted resource attribute leaked: %s", encoded)
				}
			}
		})
	}
}

func TestDecodeRejectsInvalidAndExcessiveOTLP(t *testing.T) {
	if _, err := Decode([]byte(`{"other":[]}`), nil, time.Now()); !errors.Is(err, ErrInvalid) {
		t.Fatal("missing resourceSpans accepted")
	}
	scopes := make([]any, 33)
	for index := range scopes {
		scopes[index] = map[string]any{"spans": []any{}}
	}
	body, _ := json.Marshal(map[string]any{"resourceSpans": []any{map[string]any{"scopeSpans": scopes}}})
	if _, err := Decode(body, nil, time.Now()); !errors.Is(err, ErrTooMany) {
		t.Fatal("unbounded scopes accepted")
	}
}

func TestDecodeOnlyKeepsDatabaseAncestorChain(t *testing.T) {
	now := time.Now().UTC()
	attr := func(key, value string) map[string]any {
		return map[string]any{"key": key, "value": map[string]string{"stringValue": value}}
	}
	traceID := "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	makeSpan := func(id, parent string, db bool) map[string]any {
		span := map[string]any{"traceId": traceID, "spanId": id, "parentSpanId": parent,
			"startTimeUnixNano": now.Add(-time.Second).UnixNano(), "endTimeUnixNano": now.UnixNano()}
		if db {
			span["kind"] = 3
			span["attributes"] = []any{attr("db.system.name", "postgresql"),
				attr("server.address", "pg-a"), attr("server.port", "5432"), attr("db.namespace", "orders")}
		}
		return span
	}
	root := "1111111111111111"
	parent := "2222222222222222"
	db := "3333333333333333"
	sibling := "4444444444444444"
	unrelated := "5555555555555555"
	body, _ := json.Marshal(map[string]any{"resourceSpans": []any{map[string]any{
		"resource": map[string]any{"attributes": []any{attr("service.name", "checkout")}},
		"scopeSpans": []any{map[string]any{"spans": []any{makeSpan(root, "", false),
			makeSpan(parent, root, false), makeSpan(db, parent, true),
			makeSpan(sibling, root, false), makeSpan(unrelated, "", false)}}}}}})
	result, err := Decode(body, []Asset{{ID: "asset-a", Host: "pg-a", Port: 5432, Database: "orders"}}, now)
	if err != nil || result.Received != 5 || result.Rejected != 2 || len(result.Spans) != 3 {
		t.Fatalf("unrelated branch was retained: %+v %v", result, err)
	}
	for _, span := range result.Spans {
		if span.SpanID == sibling || span.SpanID == unrelated || span.AssetID != "asset-a" {
			t.Fatalf("trace crossed the database parent chain: %+v", span)
		}
	}
}

func TestDecodeRejectsAmbiguousSpanIdentity(t *testing.T) {
	now := time.Now().UTC()
	attribute := func(key, value string) map[string]any {
		return map[string]any{"key": key, "value": map[string]string{"stringValue": value}}
	}
	span := map[string]any{"traceId": "cccccccccccccccccccccccccccccccc",
		"spanId": "1111111111111111", "kind": 3,
		"startTimeUnixNano": now.Add(-time.Second).UnixNano(), "endTimeUnixNano": now.UnixNano(),
		"attributes": []any{attribute("db.system.name", "postgresql"),
			attribute("server.address", "pg-a"), attribute("server.port", "5432"),
			attribute("db.namespace", "orders")}}
	body, _ := json.Marshal(map[string]any{"resourceSpans": []any{map[string]any{
		"resource":   map[string]any{"attributes": []any{attribute("service.name", "checkout")}},
		"scopeSpans": []any{map[string]any{"spans": []any{span, span}}}}}})
	result, err := Decode(body, []Asset{{ID: "asset-a", Host: "pg-a", Port: 5432, Database: "orders"}}, now)
	if err != nil || result.Received != 2 || result.Rejected != 2 || len(result.Spans) != 0 {
		t.Fatalf("ambiguous database span entered an asset: %+v %v", result, err)
	}
}

func TestDecodeKeepsOnlyValidatedBackendPIDOnDatabaseSpan(t *testing.T) {
	now := time.Now().UTC()
	attribute := func(key, value string) map[string]any {
		return map[string]any{"key": key, "value": map[string]string{"stringValue": value}}
	}
	build := func(pid string) []byte {
		span := map[string]any{
			"traceId": "dddddddddddddddddddddddddddddddd", "spanId": "1111111111111111",
			"kind": 3, "startTimeUnixNano": now.Add(-time.Second).UnixNano(),
			"endTimeUnixNano": now.UnixNano(), "attributes": []any{
				attribute("db.system.name", "postgresql"), attribute("server.address", "pg-a"),
				attribute("server.port", "5432"), attribute("db.namespace", "orders"),
				attribute("dbsphere.pg.backend_pid", pid), attribute("db.statement", "SELECT secret")}}
		resource := map[string]any{"resource": map[string]any{"attributes": []any{attribute("service.name", "checkout")}},
			"scopeSpans": []any{map[string]any{"spans": []any{span}}}}
		body, _ := json.Marshal(map[string]any{"resourceSpans": []any{resource}})
		return body
	}
	assets := []Asset{{ID: "asset-a", Host: "pg-a", Port: 5432, Database: "orders"}}
	for _, test := range []struct {
		raw      string
		expected int
	}{{"101", 101}, {"0", 0}, {"-1", 0}, {"2147483648", 0}, {"101.5", 0}} {
		result, err := Decode(build(test.raw), assets, now)
		if err != nil || len(result.Spans) != 1 || result.Spans[0].BackendPID != test.expected {
			t.Fatalf("backend PID %q was not validated: %+v %v", test.raw, result, err)
		}
		encoded, _ := json.Marshal(result.Spans[0])
		if strings.Contains(string(encoded), "secret") {
			t.Fatal("SQL text entered decoded span")
		}
	}
}

func TestDecodeKeepsOnlyValidatedPostgresQueryID(t *testing.T) {
	now := time.Now().UTC()
	attribute := func(key, value string) map[string]any {
		return map[string]any{"key": key, "value": map[string]string{"stringValue": value}}
	}
	for _, tc := range []struct{ raw, want string }{
		{"-9223372036854775808", "-9223372036854775808"},
		{"+42", "42"}, {"0", ""}, {"9223372036854775808", ""},
		{"42;SELECT secret", ""},
	} {
		span := map[string]any{"traceId": "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
			"spanId": "1111111111111111", "kind": 3,
			"startTimeUnixNano": now.Add(-time.Second).UnixNano(), "endTimeUnixNano": now.UnixNano(),
			"attributes": []any{attribute("db.system.name", "postgresql"),
				attribute("server.address", "pg-a"), attribute("db.namespace", "orders"),
				attribute("dbsphere.pg.query_id", tc.raw), attribute("db.statement", "SELECT secret")}}
		body, _ := json.Marshal(map[string]any{"resourceSpans": []any{map[string]any{
			"resource":   map[string]any{"attributes": []any{attribute("service.name", "checkout")}},
			"scopeSpans": []any{map[string]any{"spans": []any{span}}}}}})
		result, err := Decode(body, []Asset{{ID: "asset-a", Host: "pg-a", Port: 5432, Database: "orders"}}, now)
		if err != nil || len(result.Spans) != 1 || result.Spans[0].QueryID != tc.want {
			t.Fatalf("Query ID %q was not normalized: %+v %v", tc.raw, result, err)
		}
		encoded, _ := json.Marshal(result.Spans[0])
		if strings.Contains(string(encoded), "secret") {
			t.Fatal("SQL text entered decoded span")
		}
	}
}
