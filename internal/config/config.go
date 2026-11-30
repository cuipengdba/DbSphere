package config

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"os"
	"regexp"
	"strconv"
	"strings"

	"github.com/cuipengdba/dbsphere/internal/assets"
	"github.com/cuipengdba/dbsphere/internal/collectorstate"
	"github.com/cuipengdba/dbsphere/internal/security"
)

var assetIDPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

type Config struct {
	ListenAddr       string
	DatabaseURL      string
	MasterKey        []byte
	AdminPass        string
	DockerLocalSetup bool
	ViewerPass       string
	ApproverPass     string
	ViewerAssetIDs   []string
	AutoCollect      bool
	CollectEvery     int
	CollectWorkers   int
	OTLPToken        string
	TraceDays        int
	SampleDays       int
	EventDays        int

	CollectEngineLimits map[string]int
	CollectSiteLimits   map[string]int
}

func Load() (Config, error) {
	url := os.Getenv("DBSPHERE_DATABASE_URL")
	if url == "" {
		return Config{}, errors.New("DBSPHERE_DATABASE_URL must point to an independent PostgreSQL 18 database")
	}
	password := os.Getenv("DBSPHERE_ADMIN_PASSWORD")
	if !security.NeedsInitialAdministratorPassword(password) && len(password) < 12 {
		return Config{}, errors.New("DBSPHERE_ADMIN_PASSWORD must contain at least 12 characters")
	}
	dockerSetup := os.Getenv("DBSPHERE_DOCKER_LOCAL_SETUP")
	if dockerSetup != "" && dockerSetup != "true" && dockerSetup != "false" {
		return Config{}, errors.New("DBSPHERE_DOCKER_LOCAL_SETUP must be true or false")
	}
	viewer := os.Getenv("DBSPHERE_VIEWER_PASSWORD")
	if viewer != "" && (len(viewer) < 12 || viewer == password) {
		return Config{}, errors.New("DBSPHERE_VIEWER_PASSWORD must be distinct and contain at least 12 characters")
	}
	approver := os.Getenv("DBSPHERE_APPROVER_PASSWORD")
	if approver != "" && (len(approver) < 12 || approver == password || approver == viewer) {
		return Config{}, errors.New("DBSPHERE_APPROVER_PASSWORD must be distinct and contain at least 12 characters")
	}
	var viewerAssetIDs []string
	if raw := os.Getenv("DBSPHERE_VIEWER_ASSET_IDS"); raw != "" {
		if viewer == "" {
			return Config{}, errors.New("DBSPHERE_VIEWER_ASSET_IDS requires DBSPHERE_VIEWER_PASSWORD")
		}
		seen := map[string]bool{}
		for _, part := range strings.Split(raw, ",") {
			id := strings.ToLower(strings.TrimSpace(part))
			if !assetIDPattern.MatchString(id) {
				return Config{}, errors.New("DBSPHERE_VIEWER_ASSET_IDS must contain comma-separated UUIDs")
			}
			if !seen[id] {
				viewerAssetIDs = append(viewerAssetIDs, id)
				seen[id] = true
			}
		}
	}
	key, err := base64.StdEncoding.DecodeString(os.Getenv("DBSPHERE_MASTER_KEY"))
	if err != nil || len(key) != 32 {
		return Config{}, errors.New("DBSPHERE_MASTER_KEY must be a base64-encoded 32-byte key")
	}
	repeated := true
	for _, value := range key[1:] {
		if value != key[0] {
			repeated = false
			break
		}
	}
	if repeated {
		return Config{}, errors.New("DBSPHERE_MASTER_KEY must not use a repeated-byte placeholder")
	}
	host := os.Getenv("DBSPHERE_HOST")
	if host == "" {
		host = "127.0.0.1"
	}
	port := 8080
	if value := os.Getenv("DBSPHERE_PORT"); value != "" {
		port, err = strconv.Atoi(value)
		if err != nil || port < 1 || port > 65535 {
			return Config{}, errors.New("DBSPHERE_PORT must be between 1 and 65535")
		}
	}
	interval := 60
	if value := os.Getenv("DBSPHERE_COLLECT_INTERVAL_SECONDS"); value != "" {
		interval, err = strconv.Atoi(value)
		if err != nil || interval < collectorstate.MinimumIntervalSeconds || interval > 3600 {
			return Config{}, errors.New("DBSPHERE_COLLECT_INTERVAL_SECONDS must be between 10 and 3600")
		}
	}
	workers := 4
	if value := os.Getenv("DBSPHERE_COLLECT_WORKERS"); value != "" {
		workers, err = strconv.Atoi(value)
		if err != nil || workers < 1 || workers > 16 {
			return Config{}, errors.New("DBSPHERE_COLLECT_WORKERS must be between 1 and 16")
		}
	}
	collectorFlag := os.Getenv("DBSPHERE_ENABLE_GO_COLLECTOR")
	if collectorFlag != "" && collectorFlag != "true" && collectorFlag != "false" {
		return Config{}, errors.New("DBSPHERE_ENABLE_GO_COLLECTOR must be true or false")
	}
	autoCollect := collectorFlag == "true"
	engineLimits, err := collectionLimits("DBSPHERE_COLLECT_ENGINE_LIMITS", func(key string) bool {
		return key == "postgres" || assets.IsSupportedRuntime(key) && key != "linux" && key != "k8s" && key != "managed"
	})
	if err != nil {
		return Config{}, err
	}
	siteLimits, err := collectionLimits("DBSPHERE_COLLECT_SITE_LIMITS", collectionSitePattern.MatchString)
	if err != nil {
		return Config{}, err
	}
	otlpToken := os.Getenv("DBSPHERE_OTLP_TOKEN")
	if otlpToken != "" && len(otlpToken) < 32 {
		return Config{}, errors.New("DBSPHERE_OTLP_TOKEN must contain at least 32 characters")
	}
	traceDays := 7
	if value := os.Getenv("DBSPHERE_TRACE_RETENTION_DAYS"); value != "" {
		traceDays, err = strconv.Atoi(value)
		if err != nil || traceDays < 1 || traceDays > 3650 {
			return Config{}, errors.New("DBSPHERE_TRACE_RETENTION_DAYS must be between 1 and 3650")
		}
	}
	sampleDays := 0
	if value := os.Getenv("DBSPHERE_RETENTION_DAYS"); value != "" {
		sampleDays, err = strconv.Atoi(value)
		if err != nil || sampleDays < 1 || sampleDays > 3650 {
			return Config{}, errors.New("DBSPHERE_RETENTION_DAYS must be between 1 and 3650")
		}
	}
	eventDays := 0
	if value := os.Getenv("DBSPHERE_EVENT_RETENTION_DAYS"); value != "" {
		eventDays, err = strconv.Atoi(value)
		if err != nil || eventDays < 1 || eventDays > 3650 {
			return Config{}, errors.New("DBSPHERE_EVENT_RETENTION_DAYS must be between 1 and 3650")
		}
	}
	return Config{ListenAddr: net.JoinHostPort(host, strconv.Itoa(port)),
		DatabaseURL: url, MasterKey: key, AdminPass: password, DockerLocalSetup: dockerSetup == "true", ViewerPass: viewer, ApproverPass: approver,
		ViewerAssetIDs: viewerAssetIDs,
		AutoCollect:    autoCollect, CollectEvery: interval, CollectWorkers: workers,
		CollectEngineLimits: engineLimits, CollectSiteLimits: siteLimits,
		OTLPToken: otlpToken, TraceDays: traceDays,
		SampleDays: sampleDays, EventDays: eventDays}, nil
}

var collectionSitePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,62}$`)

func collectionLimits(name string, validKey func(string) bool) (map[string]int, error) {
	limits := map[string]int{}
	if raw := os.Getenv(name); raw != "" {
		if err := json.Unmarshal([]byte(raw), &limits); err != nil || limits == nil || len(limits) > 100 {
			return nil, errors.New(name + " must be a JSON object of at most 100 collection limits")
		}
	}
	for key, value := range limits {
		if !validKey(key) || value < 1 || value > 100 {
			return nil, errors.New(name + " contains an invalid key or a limit outside 1–100")
		}
	}
	return limits, nil
}
