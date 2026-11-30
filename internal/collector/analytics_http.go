package collector

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
)

var (
	errAnalyticsPermission = errors.New("observability endpoint denied access")
	errAnalyticsMissing    = errors.New("observability signal is unavailable")
)

func newAnalyticsClient(target Target) (*http.Client, url.URL) {
	scheme := "http"
	if target.SSLMode == "require" {
		scheme = "https"
	}
	transport := &http.Transport{
		DialContext:         (&net.Dialer{Timeout: 2 * time.Second}).DialContext,
		TLSHandshakeTimeout: 2 * time.Second,
		TLSClientConfig:     &tls.Config{MinVersion: tls.VersionTLS12},
	}
	client := &http.Client{Transport: transport, Timeout: 4 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return client, url.URL{Scheme: scheme, Host: net.JoinHostPort(target.Host, strconv.Itoa(target.Port))}
}

func readAnalyticsHTTP(ctx context.Context, client *http.Client, endpoint url.URL, method, body, user, password string) ([]byte, error) {
	request, err := http.NewRequestWithContext(ctx, method, endpoint.String(), strings.NewReader(body))
	if err != nil {
		return nil, err
	}
	if user != "" {
		request.SetBasicAuth(user, password)
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusUnauthorized || response.StatusCode == http.StatusForbidden {
		return nil, errAnalyticsPermission
	}
	if response.StatusCode != http.StatusOK {
		// ClickHouse may return SQL permission errors with status 500.
		if response.Header.Get("X-ClickHouse-Exception-Code") == "497" {
			return nil, errAnalyticsPermission
		}
		return nil, errAnalyticsMissing
	}
	return readBoundedMetrics(response.Body, 4<<20)
}

func analyticsSignal(key, source string, err error) collectoradapter.Signal {
	signal := collectoradapter.Signal{Key: key, Source: source, Status: "ok"}
	switch {
	case errors.Is(err, errAnalyticsPermission):
		signal.Status, signal.Reason = "limited_permissions", "采集权限不足"
	case err != nil:
		signal.Status, signal.Reason = "unavailable", "本次观测未取得数据"
	}
	return signal
}

func IsAnalyticsPermissionError(err error) bool {
	return errors.Is(err, errAnalyticsPermission)
}
