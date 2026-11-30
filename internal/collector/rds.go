package collector

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/cloudwatch"
	cw "github.com/aws/aws-sdk-go-v2/service/cloudwatch/types"
	"github.com/aws/aws-sdk-go-v2/service/rds"
	"github.com/aws/smithy-go"
)

const rdsPeriod = time.Minute
const rdsLookback = 15 * time.Minute

var rdsRegionPattern = regexp.MustCompile(`^[a-z]{2}(?:-[a-z0-9]+){1,3}-[1-9][0-9]*$`)
var rdsInstancePattern = regexp.MustCompile(`^[a-z][a-z0-9-]{0,62}$`)

type rdsBinding struct {
	Host       string `json:"host"`
	Region     string `json:"region"`
	InstanceID string `json:"instanceId"`
}

type rdsClients struct {
	rds        *rds.Client
	cloudWatch *cloudwatch.Client
}

// RDSCollector augments PostgreSQL observations for explicitly bound endpoints.
type RDSCollector struct {
	bindings map[string]rdsBinding
	clients  sync.Map
}

func NewRDSCollector(raw string) (*RDSCollector, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	if len(raw) > 128*1024 {
		return nil, errors.New("DBSPHERE_RDS_BINDINGS exceeds 128 KiB")
	}
	var bindings []rdsBinding
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&bindings); err != nil || decoder.Decode(new(any)) != io.EOF || bindings == nil {
		return nil, errors.New("DBSPHERE_RDS_BINDINGS must contain an array of RDS bindings")
	}
	collector := &RDSCollector{bindings: make(map[string]rdsBinding, len(bindings))}
	for index, binding := range bindings {
		binding.Host = normalizeRDSHost(binding.Host)
		suffix := "." + binding.Region + ".rds.amazonaws.com"
		if strings.HasPrefix(binding.Region, "cn-") {
			suffix += ".cn"
		}
		if !rdsRegionPattern.MatchString(binding.Region) || !rdsInstancePattern.MatchString(binding.InstanceID) ||
			strings.Contains(binding.InstanceID, "--") || strings.HasSuffix(binding.InstanceID, "-") ||
			!strings.HasSuffix(binding.Host, suffix) || len(binding.Host) <= len(suffix) ||
			strings.ContainsAny(binding.Host, " /:@\t\r\n") {
			return nil, fmt.Errorf("invalid RDS binding at position %d", index+1)
		}
		if _, ok := collector.bindings[binding.Host]; ok {
			return nil, fmt.Errorf("duplicate RDS host at position %d", index+1)
		}
		collector.bindings[binding.Host] = binding
	}
	return collector, nil
}

func normalizeRDSHost(host string) string {
	return strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
}

type RDSPoint struct {
	At    time.Time `json:"at"`
	Value float64   `json:"value"`
}

type RDSMetric struct {
	Name   string     `json:"name"`
	Unit   string     `json:"unit"`
	Status string     `json:"status"`
	Points []RDSPoint `json:"points,omitempty"`
}

type RDSSnapshot struct {
	Source           string      `json:"source"`
	Status           string      `json:"status"`
	Region           string      `json:"region"`
	InstanceID       string      `json:"instanceId"`
	PeriodSeconds    int         `json:"periodSeconds"`
	IdentityVerified bool        `json:"identityVerified"`
	WindowStart      time.Time   `json:"windowStart"`
	WindowEnd        time.Time   `json:"windowEnd"`
	DatabaseAt       *time.Time  `json:"databaseAt,omitempty"`
	LatestAt         *time.Time  `json:"latestAt,omitempty"`
	OffsetSeconds    *int64      `json:"offsetSeconds,omitempty"`
	Metrics          []RDSMetric `json:"metrics,omitempty"`
}

func (snapshot *RDSSnapshot) AlignDatabaseSample(at time.Time) {
	snapshot.DatabaseAt = &at
	if snapshot.LatestAt != nil {
		offset := int64(at.Sub(*snapshot.LatestAt).Seconds())
		snapshot.OffsetSeconds = &offset
	}
}

func (c *RDSCollector) Collect(ctx context.Context, target Target) *RDSSnapshot {
	if c == nil || postgresAdapterProfile(target) != "aws-rds-postgresql" {
		return nil
	}
	binding, ok := c.bindings[normalizeRDSHost(target.Host)]
	if !ok {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	end := time.Now().UTC().Truncate(rdsPeriod)
	snapshot := &RDSSnapshot{Source: "AWS/RDS CloudWatch", Status: "unavailable", Region: binding.Region,
		InstanceID: binding.InstanceID, PeriodSeconds: int(rdsPeriod.Seconds()), WindowStart: end.Add(-rdsLookback), WindowEnd: end}
	clients, err := c.regionClients(ctx, binding.Region)
	if err != nil {
		snapshot.Status = "credentials_unavailable"
		return snapshot
	}
	instances, err := clients.rds.DescribeDBInstances(ctx, &rds.DescribeDBInstancesInput{DBInstanceIdentifier: aws.String(binding.InstanceID)})
	if err != nil {
		snapshot.Status = rdsAPIStatus(err)
		return snapshot
	}
	if len(instances.DBInstances) != 1 || instances.Marker != nil {
		snapshot.Status = "identity_mismatch"
		return snapshot
	}
	instance := instances.DBInstances[0]
	if aws.ToString(instance.DBInstanceIdentifier) != binding.InstanceID || aws.ToString(instance.Engine) != "postgres" ||
		strings.SplitN(aws.ToString(instance.EngineVersion), ".", 2)[0] != "18" || instance.Endpoint == nil ||
		normalizeRDSHost(aws.ToString(instance.Endpoint.Address)) != binding.Host || int(aws.ToInt32(instance.Endpoint.Port)) != target.Port {
		snapshot.Status = "identity_mismatch"
		return snapshot
	}
	snapshot.IdentityVerified = true
	if err := snapshot.getMetrics(ctx, clients.cloudWatch); err != nil {
		snapshot.Status = rdsAPIStatus(err)
	}
	return snapshot
}

func (c *RDSCollector) regionClients(ctx context.Context, region string) (*rdsClients, error) {
	if cached, ok := c.clients.Load(region); ok {
		return cached.(*rdsClients), nil
	}
	cfg, err := config.LoadDefaultConfig(ctx, config.WithRegion(region), config.WithRetryMaxAttempts(3))
	if err != nil {
		return nil, err
	}
	clients := &rdsClients{rds: rds.NewFromConfig(cfg), cloudWatch: cloudwatch.NewFromConfig(cfg)}
	actual, _ := c.clients.LoadOrStore(region, clients)
	return actual.(*rdsClients), nil
}

var rdsMetricDefinitions = []struct {
	id, name string
	unit     cw.StandardUnit
}{
	{"cpu", "CPUUtilization", cw.StandardUnitPercent},
	{"connections", "DatabaseConnections", cw.StandardUnitCount},
	{"storage", "FreeStorageSpace", cw.StandardUnitBytes},
	{"read_latency", "ReadLatency", cw.StandardUnitSeconds},
	{"write_latency", "WriteLatency", cw.StandardUnitSeconds},
}

func (snapshot *RDSSnapshot) getMetrics(ctx context.Context, client *cloudwatch.Client) error {
	queries := make([]cw.MetricDataQuery, 0, len(rdsMetricDefinitions))
	for _, metric := range rdsMetricDefinitions {
		queries = append(queries, cw.MetricDataQuery{Id: aws.String(metric.id), ReturnData: aws.Bool(true), MetricStat: &cw.MetricStat{
			Metric: &cw.Metric{Namespace: aws.String("AWS/RDS"), MetricName: aws.String(metric.name), Dimensions: []cw.Dimension{
				{Name: aws.String("DBInstanceIdentifier"), Value: aws.String(snapshot.InstanceID)},
			}},
			Period: aws.Int32(int32(snapshot.PeriodSeconds)), Stat: aws.String("Average"), Unit: metric.unit,
		}})
	}
	result, err := client.GetMetricData(ctx, &cloudwatch.GetMetricDataInput{StartTime: &snapshot.WindowStart, EndTime: &snapshot.WindowEnd,
		MetricDataQueries: queries, ScanBy: cw.ScanByTimestampAscending, MaxDatapoints: aws.Int32(100)})
	if err != nil {
		return err
	}
	results := make(map[string]cw.MetricDataResult, len(rdsMetricDefinitions))
	for _, row := range result.MetricDataResults {
		results[aws.ToString(row.Id)] = row
	}
	snapshot.Status = "ok"
	for _, definition := range rdsMetricDefinitions {
		row := results[definition.id]
		metric := RDSMetric{Name: definition.name, Unit: string(definition.unit), Status: "missing"}
		if row.StatusCode == cw.StatusCodeForbidden {
			metric.Status = "limited_permissions"
		} else if row.StatusCode == cw.StatusCodeComplete || row.StatusCode == cw.StatusCodePartialData {
			metric.Points = rdsPoints(row, snapshot.WindowStart, snapshot.WindowEnd)
			if len(metric.Points) > 0 {
				latest := metric.Points[len(metric.Points)-1].At
				if snapshot.LatestAt == nil || latest.After(*snapshot.LatestAt) {
					snapshot.LatestAt = &latest
				}
				metric.Status = "ok"
				if row.StatusCode == cw.StatusCodePartialData || latest.Before(snapshot.WindowEnd.Add(-3*rdsPeriod)) {
					metric.Status = "partial"
				}
			}
		}
		if metric.Status != "ok" || result.NextToken != nil {
			snapshot.Status = "partial"
		}
		snapshot.Metrics = append(snapshot.Metrics, metric)
	}
	return nil
}

func rdsPoints(result cw.MetricDataResult, start, end time.Time) []RDSPoint {
	points := make([]RDSPoint, 0, int(rdsLookback/rdsPeriod))
	if len(result.Values) != len(result.Timestamps) {
		return points
	}
	var last time.Time
	for i, timestamp := range result.Timestamps {
		value := result.Values[i]
		if timestamp.Before(start) || !timestamp.Before(end) || !timestamp.After(last) || math.IsNaN(value) || math.IsInf(value, 0) {
			continue
		}
		last = timestamp
		points = append(points, RDSPoint{At: timestamp.UTC(), Value: value})
		if len(points) == cap(points) {
			break
		}
	}
	return points
}

func rdsAPIStatus(err error) string {
	var api smithy.APIError
	if errors.As(err, &api) {
		switch api.ErrorCode() {
		case "AccessDenied", "AccessDeniedException", "UnauthorizedOperation", "AuthorizationError":
			return "limited_permissions"
		case "Throttling", "ThrottlingException", "TooManyRequestsException", "LimitExceeded", "RequestLimitExceeded":
			return "rate_limited"
		case "DBInstanceNotFound", "DBInstanceNotFoundFault":
			return "identity_mismatch"
		case "InvalidClientTokenId", "UnrecognizedClientException", "ExpiredToken", "ExpiredTokenException", "InvalidSignatureException":
			return "credentials_unavailable"
		}
	}
	return "unavailable"
}
