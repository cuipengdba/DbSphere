package store

import (
	"encoding/json"
	"slices"
	"sort"
	"time"

	"github.com/cuipengdba/dbsphere/internal/trace"
)

const traceRequestPathLimit = 12

type requestSpanObservation struct {
	observedTraceSpan
	Route         string
	Endpoint      string
	ServiceVersion string
	Transport      string
	MessageSystem  string
	Sampling      *float64
	ReceivedAt    *time.Time
	TimingAnomaly bool
	ReportedPod   json.RawMessage
	VerifiedPod   json.RawMessage
}

type requestPathStep struct {
	Service  string    `json:"service"`
	ServiceVersion string `json:"serviceVersion,omitempty"`
	Transport string `json:"transport,omitempty"`
	MessageSystem string `json:"messageSystem,omitempty"`
	SpanID   string    `json:"spanId"`
	ParentID string    `json:"parentSpanId,omitempty"`
	Status   string    `json:"status"`
	Kind     string    `json:"kind"`
	At       time.Time `json:"startedAt"`
	Duration int64     `json:"durationMs"`
	Sampling *float64  `json:"samplingProbability"`
	Clock    string    `json:"clock"`
}

type requestPathEvidence struct {
	TraceID        string                `json:"traceId"`
	DatabaseSpanID string                `json:"databaseSpanId"`
	DatabaseKind   string                `json:"databaseKind"`
	Steps          []requestPathStep     `json:"steps"`
	ParentState    string                `json:"parentState"`
	MissingParent  string                `json:"missingParentSpanId,omitempty"`
	ClockAnomaly   bool                  `json:"clockAnomaly"`
	BackendState   string                `json:"backendState"`
	BackendPID     int                   `json:"backendPid,omitempty"`
	BlockerPID     int                   `json:"blockerPid,omitempty"`
	BackendSample  string                `json:"backendSampleId,omitempty"`
	Route          string                `json:"route"`
	PoolerState    string                `json:"poolerState,omitempty"`
	PoolerSample   string                `json:"poolerSampleId,omitempty"`
	Infrastructure requestInfrastructure `json:"infrastructure"`
}

func traceRequestPaths(spans []requestSpanObservation, samples map[string]sampleObservation) ([]requestPathEvidence, bool) {
	indexed := indexRequestSpans(spans)
	ordered := make([]sampleObservation, 0, len(samples))
	for _, sample := range samples {
		ordered = append(ordered, sample)
	}
	sort.Slice(ordered, func(i, j int) bool {
		if ordered[i].At.Equal(ordered[j].At) {
			return ordered[i].ID < ordered[j].ID
		}
		return ordered[i].At.After(ordered[j].At)
	})
	paths := []requestPathEvidence{}
	for _, span := range spans {
		if !trace.IsDatabaseTargetSpan(span.Kind) {
			continue
		}
		if phase, _ := trace.ConnectionStage(span.Kind); phase != "" {
			continue
		}
		path := requestPathEvidence{TraceID: span.TraceID, DatabaseSpanID: span.SpanID, ParentState: "complete",
			DatabaseKind: span.Kind, BackendPID: span.BackendPID, Route: span.Route}
		path.followParents(span, indexed)
		if span.Kind == "postgresql_client" {
			path.attachBackend(span, ordered)
			path.Infrastructure = collectRequestInfrastructure(span, ordered)
		}
		paths = append(paths, path)
	}
	// Prefer links with database-side evidence while preserving order for equal states.
	sort.SliceStable(paths, func(i, j int) bool {
		return paths[i].BackendState == "matched" && paths[j].BackendState != "matched"
	})
	recordRequestIdentityChanges(paths)
	if len(paths) > traceRequestPathLimit {
		return paths[:traceRequestPathLimit], true
	}
	return paths, false
}

func indexRequestSpans(spans []requestSpanObservation) map[[2]string]requestSpanObservation {
	indexed := make(map[[2]string]requestSpanObservation, len(spans))
	for _, span := range spans {
		indexed[[2]string{span.TraceID, span.SpanID}] = span
	}
	return indexed
}

func (p *requestPathEvidence) followParents(span requestSpanObservation, indexed map[[2]string]requestSpanObservation) {
	seen := map[string]bool{}
	for {
		clock := "observed"
		if span.TimingAnomaly {
			clock, p.ClockAnomaly = "unreliable", true
		} else if span.ReceivedAt == nil {
			clock = "unavailable"
		}
		p.Steps = append(p.Steps, requestPathStep{Service: span.Service, SpanID: span.SpanID, ParentID: span.ParentSpanID, Kind: span.Kind, Status: span.Status,
			ServiceVersion: span.ServiceVersion, Transport: span.Transport, MessageSystem: span.MessageSystem,
			At: span.Start, Duration: span.End.Sub(span.Start).Milliseconds(), Sampling: span.Sampling, Clock: clock})
		if span.ParentSpanID == "" {
			if len(p.Steps) == 1 {
				p.ParentState = "database_root"
			}
			break
		}
		seen[span.SpanID] = true
		if seen[span.ParentSpanID] {
			p.ParentState = "cycle"
			break
		}
		if len(p.Steps) >= 32 {
			p.ParentState = "depth_limit"
			break
		}
		parent, ok := indexed[[2]string{span.TraceID, span.ParentSpanID}]
		if !ok {
			p.ParentState, p.MissingParent = "missing_parent", span.ParentSpanID
			break
		}
		if !traceParentTimeCompatible(parent, span) {
			p.ParentState = "time_conflict"
			p.ClockAnomaly = true
			break
		}
		span = parent
	}
	slices.Reverse(p.Steps)
}

func traceParentTimeCompatible(parent, child requestSpanObservation) bool {
	return !parent.TimingAnomaly && !child.TimingAnomaly && traceSpansOverlap(parent.observedTraceSpan, child.observedTraceSpan)
}

func traceSpansOverlap(parent, child observedTraceSpan) bool {
	return !parent.End.Before(parent.Start) && !child.End.Before(child.Start) &&
		!parent.End.Before(child.Start) && !parent.Start.After(child.End)
}

func (p *requestPathEvidence) attachBackend(span requestSpanObservation, samples []sampleObservation) {
	p.BackendState = "no_lock_evidence"
	if p.BackendPID == 0 {
		p.BackendState = "pid_unreported"
	}
	if span.TimingAnomaly {
		p.BackendState = "time_unreliable"
		if p.Route == "pgbouncer" {
			p.PoolerState = "time_unreliable"
		}
		return
	}
	if p.Route == "pgbouncer" {
		p.PoolerState = "mapped_endpoint"
	}
	for _, sample := range samples {
		if sample.At.Before(span.Start) || sample.At.After(span.End) {
			continue
		}
		pooler := object(sample.Metrics["pgbouncer"])
		if p.Route == "pgbouncer" && p.PoolerSample == "" && stringValue(pooler["status"]) == "ok" &&
			inRequestWindow(sourceObservationTime(pooler, sample.At), span) {
			p.PoolerState, p.PoolerSample = "pool_sample_observed", sample.ID
		}
		if p.BackendPID == 0 || p.BackendState == "matched" {
			continue
		}
		if blocker := matchedLockWaitBlocker(sample, span.Start, span.End, p.BackendPID); blocker > 0 {
			p.BackendState, p.BlockerPID, p.BackendSample = "matched", blocker, sample.ID
			continue
		}
		chain := object(object(sample.Metrics["diagnostics"])["lockChain"])
		if p.BackendState == "no_lock_evidence" && sample.Status == "ok" &&
			stringValue(chain["status"]) == "ok" && len(list(chain["data"])) != 0 {
			p.BackendState, p.BackendSample = "mismatch", sample.ID
		}
	}
}
