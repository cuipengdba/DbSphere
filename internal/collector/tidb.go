package collector

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
)

// TiDBMetrics keeps component observations bounded and records endpoint
// availability so a missing PD or TiKV signal remains visible in the sample.
type TiDBMetrics struct {
	PDCluster    map[string]any `json:"pdCluster,omitempty"`
	PDStatus     string         `json:"pdStatus"`
	TiKVStatus   string         `json:"tikvStatus"`
	TiKVMetricCount int        `json:"tikvMetricCount"`
}

func collectTiDBComponents(ctx context.Context, target Target) (TiDBMetrics, []collectoradapter.Signal) {
	metrics := TiDBMetrics{PDStatus: "unavailable", TiKVStatus: "unavailable"}
	signals := []collectoradapter.Signal{
		{Key: "tidbPD", Source: "PD /pd/api/v1/cluster"},
		{Key: "tidbTiKV", Source: "TiKV /metrics"},
	}
	client := &http.Client{Timeout: 2 * time.Second}
	base := func(port int) string {
		return "http://" + target.Host + ":" + strconv.Itoa(port)
	}
	request := func(endpoint string) ([]byte, int, error) {
		u, err := url.Parse(endpoint)
		if err != nil || u.Hostname() == "" {
			return nil, 0, err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
		if err != nil {
			return nil, 0, err
		}
		response, err := client.Do(req)
		if err != nil {
			return nil, 0, err
		}
		defer response.Body.Close()
		body, err := io.ReadAll(io.LimitReader(response.Body, 512*1024))
		return body, response.StatusCode, err
	}
	if body, status, err := request(base(2379) + "/pd/api/v1/cluster"); err == nil && status >= 200 && status < 300 {
		if json.Unmarshal(body, &metrics.PDCluster) == nil {
			metrics.PDStatus = "ok"
			signals[0].Status = "ok"
		} else {
			signals[0].Status, signals[0].Reason = "unavailable", "PD returned invalid JSON"
		}
	} else {
		signals[0].Status, signals[0].Reason = "unavailable", "PD endpoint unavailable"
	}
	if body, status, err := request(base(20180) + "/metrics"); err == nil && status >= 200 && status < 300 {
		for _, line := range strings.Split(string(body), "\n") {
			if strings.TrimSpace(line) != "" && !strings.HasPrefix(line, "#") {
				metrics.TiKVMetricCount++
			}
		}
		metrics.TiKVStatus, signals[1].Status = "ok", "ok"
	} else {
		signals[1].Status, signals[1].Reason = "unavailable", "TiKV metrics endpoint unavailable"
	}
	return metrics, signals
}
