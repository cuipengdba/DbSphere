package collector

import (
	"context"
	"errors"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
)

var (
	ErrDorisMetrics = errors.New("Doris metrics do not identify the configured FE or BE role")
	dorisVersion    = regexp.MustCompile(`(?:^|[^0-9])3\.([0-9]{1,2})\.([0-9]{1,2})(?:$|[^0-9])`)
)

type DorisAdapter struct{}

var _ collectoradapter.Adapter = DorisAdapter{}

type DorisMetrics struct {
	Node    string        `json:"node"`
	Role    string        `json:"role"`
	Version string        `json:"version,omitempty"`
	Metrics []DorisMetric `json:"metrics"`
	Disks   []DorisDisk   `json:"disks"`
}

type DorisMetric struct {
	Name   string            `json:"name"`
	Labels map[string]string `json:"labels,omitempty"`
	Value  float64           `json:"value"`
}

type DorisDisk struct {
	Path      string   `json:"path"`
	FreeBytes *float64 `json:"freeBytes,omitempty"`
	SizeBytes *float64 `json:"sizeBytes,omitempty"`
}

var dorisSignals = map[string]bool{
	"doris_fe_node_info": true, "doris_fe_connection_total": true,
	"doris_fe_query_total": true, "doris_fe_query_err": true, "doris_fe_query_latency_ms": true,
	"doris_fe_qps": true, "doris_fe_max_journal_id": true, "doris_fe_version": true,
	"doris_be_tablet_num": true, "doris_be_engine_requests_total": true, "doris_be_version": true,
	"doris_be_disks_total_capacity": true, "doris_be_disks_avail_capacity": true,
	"doris_be_disks_data_used_capacity": true, "doris_be_disks_state": true,
}

func (DorisAdapter) Collect(ctx context.Context, target Target, password string) (collectoradapter.Snapshot, error) {
	if target.Database != "fe" && target.Database != "be" {
		return collectoradapter.Snapshot{}, ErrDorisMetrics
	}
	client, endpoint := newAnalyticsClient(target)
	defer client.CloseIdleConnections()
	endpoint.Path = "/metrics"
	user := ""
	if password != "" {
		user = target.Username
	}
	body, err := readAnalyticsHTTP(ctx, client, endpoint, http.MethodGet, "", user, password)
	if err != nil {
		return collectoradapter.Snapshot{}, err
	}
	detail := DorisMetrics{Node: endpoint.Host, Role: target.Database, Metrics: []DorisMetric{}, Disks: []DorisDisk{}}
	partial, version := collectDorisMetrics(body, &detail)
	if len(detail.Metrics) == 0 && len(detail.Disks) == 0 {
		return collectoradapter.Snapshot{}, ErrDorisMetrics
	}
	encrypted := target.SSLMode == "require"
	report := collectoradapter.Report{
		Contract: collectoradapter.ContractVersion, Engine: "doris", Product: "Apache Doris", Profile: "doris-3.x-metrics",
		Version: version, Role: target.Database,
		Transport: collectoradapter.Transport{ReadOnly: true, Encrypted: encrypted, Verified: encrypted},
		Signals:   []collectoradapter.Signal{{Key: "server", Source: "/metrics", Status: "ok"}},
	}
	signal := analyticsSignal("dorisMetrics", "/metrics", nil)
	if partial {
		signal.Status, signal.Reason = "partial", "采样最多保留 128 项指标及 64 个存储路径"
	}
	report.Signals = append(report.Signals, signal)
	if detail.Role == "be" && len(detail.Disks) == 0 {
		report.Signals = append(report.Signals, analyticsSignal("dorisStorage", "doris_be_disks_*_capacity", errAnalyticsMissing))
	}
	return collectoradapter.Snapshot{Report: report, Metrics: map[string]any{
		"doris": detail, "version_num": report.Version, "role": report.Role,
	}}, nil
}

func collectDorisMetrics(body []byte, detail *DorisMetrics) (bool, int) {
	prefix := "doris_" + detail.Role + "_"
	paths := make(map[string]int)
	var partial bool
	var version int
	for _, line := range strings.Split(string(body), "\n") {
		if !strings.HasPrefix(line, prefix) {
			continue
		}
		match := metricLine.FindStringSubmatch(line)
		if match == nil || !dorisSignals[match[1]] {
			continue
		}
		value, err := strconv.ParseFloat(match[3], 64)
		if err != nil || math.IsNaN(value) || math.IsInf(value, 0) || value < 0 {
			continue
		}
		labels := parseMetricLabels(match[2])
		if match[1] == prefix+"version" {
			if build := dorisVersion.FindStringSubmatch(labels["version"]); len(build) == 3 {
				detail.Version = strings.Trim(labels["version"], " ")
				minor, _ := strconv.Atoi(build[1])
				patch, _ := strconv.Atoi(build[2])
				version = 30000 + minor*100 + patch
			}
		}
		if (match[1] == "doris_be_disks_total_capacity" || match[1] == "doris_be_disks_avail_capacity") && labels["path"] != "" {
			path := labels["path"]
			index, exists := paths[path]
			if !exists {
				if len(detail.Disks) == 64 {
					partial = true
					continue
				}
				index = len(detail.Disks)
				paths[path] = index
				detail.Disks = append(detail.Disks, DorisDisk{Path: path})
			}
			if match[1] == "doris_be_disks_total_capacity" {
				detail.Disks[index].SizeBytes = &value
			} else {
				detail.Disks[index].FreeBytes = &value
			}
			continue
		}
		if len(detail.Metrics) == 128 {
			partial = true
			continue
		}
		detail.Metrics = append(detail.Metrics, DorisMetric{Name: match[1], Labels: labels, Value: value})
	}
	return partial, version
}
