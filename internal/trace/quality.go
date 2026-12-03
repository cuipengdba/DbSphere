package trace

import "regexp"

var traceToken = regexp.MustCompile(`^[A-Za-z0-9._/-]+$`)

func boundedTraceToken(value string, limit int) string {
	if len(value) > limit || !traceToken.MatchString(value) {
		return ""
	}
	return value
}

func firstTraceAttribute(attrs map[string]string, keys ...string) string {
	for _, key := range keys {
		if attrs[key] != "" {
			return attrs[key]
		}
	}
	return ""
}

func spanTransport(attrs map[string]string, database bool) string {
	switch {
	case database:
		return "database"
	case firstTraceAttribute(attrs, "rpc.system.name", "rpc.system") == "grpc":
		return "grpc"
	case boundedTraceToken(attrs["messaging.system"], 64) != "":
		return "messaging"
	case boundedTraceToken(firstTraceAttribute(attrs, "http.request.method", "http.method"), 16) != "":
		return "http"
	default:
		return ""
	}
}
