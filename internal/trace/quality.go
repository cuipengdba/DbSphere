package trace

import (
	"regexp"
	"strings"
	"time"
)

var traceToken = regexp.MustCompile(`^[A-Za-z0-9._/-]+$`)

func validTraceToken(value string) bool {
	return value == "" || traceToken.MatchString(value)
}

func samplingSource(probability *float64) string {
	if probability == nil {
		return "unknown"
	}
	return "declared"
}

func traceClockSkew(start, end, received time.Time) *int64 {
	if received.IsZero() || start.IsZero() || end.Before(start) {
		return nil
	}
	delta := received.Sub(end).Milliseconds()
	if delta < 0 {
		delta = -delta
	}
	if delta > 24*time.Hour.Milliseconds() {
		return nil
	}
	return &delta
}

func normalizeTransport(value string) string {
	return strings.ToLower(strings.TrimSpace(value))
}
