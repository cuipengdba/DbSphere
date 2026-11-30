package collector

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"os"
	"regexp"
	"strconv"
	"time"

	"github.com/cuipengdba/dbsphere/pkg/collectoradapter"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
	"go.mongodb.org/mongo-driver/v2/mongo/readpref"
)

var (
	ErrMongoDBVersion = errors.New("MongoDB monitoring requires a MongoDB 8.0 mongod endpoint")
	ErrMongoDBTLS     = errors.New("MongoDB monitoring CA file cannot be loaded")
	mongoDBVersion    = regexp.MustCompile(`^8\.0\.([0-9]{1,2})(?:[-+].*)?$`)
)

type MongoDBAdapter struct{}

var _ collectoradapter.Adapter = MongoDBAdapter{}

type MongoDBMetrics struct {
	Version     string              `json:"version"`
	ReplicaSet  string              `json:"replicaSet,omitempty"`
	ReplicaID   string              `json:"replicaId,omitempty"`
	Address     string              `json:"address,omitempty"`
	Primary     string              `json:"primary,omitempty"`
	Term        string              `json:"term,omitempty"`
	ObservedAt  *time.Time          `json:"observedAt,omitempty"`
	Connections *MongoDBConnections `json:"connections,omitempty"`
	Operations  *MongoDBOperations  `json:"operations,omitempty"`
	Cache       *MongoDBCache       `json:"cache,omitempty"`
	Members     []MongoDBMember     `json:"members"`
}

type MongoDBConnections struct {
	Current   int64 `bson:"current" json:"current"`
	Available int64 `bson:"available" json:"available"`
	Active    int64 `bson:"active" json:"active"`
}

type MongoDBOperations struct {
	Insert  int64 `bson:"insert" json:"insert"`
	Query   int64 `bson:"query" json:"query"`
	Update  int64 `bson:"update" json:"update"`
	Delete  int64 `bson:"delete" json:"delete"`
	GetMore int64 `bson:"getmore" json:"getMore"`
	Command int64 `bson:"command" json:"command"`
}

type MongoDBCache struct {
	CurrentBytes int64 `bson:"bytes currently in the cache" json:"currentBytes"`
	MaxBytes     int64 `bson:"maximum bytes configured" json:"maxBytes"`
	DirtyBytes   int64 `bson:"tracked dirty bytes in the cache" json:"dirtyBytes"`
	PagesRead    int64 `bson:"pages read into cache" json:"pagesRead"`
	PagesWritten int64 `bson:"pages written from cache" json:"pagesWritten"`
}

type MongoDBMember struct {
	ID         int32      `bson:"_id" json:"id"`
	Address    string     `bson:"name" json:"address"`
	State      string     `bson:"stateStr" json:"state"`
	Health     float64    `bson:"health" json:"health"`
	Self       bool       `bson:"self" json:"self"`
	AppliedAt  *time.Time `bson:"optimeDate" json:"appliedAt,omitempty"`
	ElectedAt  *time.Time `bson:"electionDate" json:"electedAt,omitempty"`
	LagSeconds *float64   `bson:"-" json:"lagSeconds,omitempty"`
}

func (MongoDBAdapter) Collect(ctx context.Context, target Target, password string) (collectoradapter.Snapshot, error) {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	address := net.JoinHostPort(target.Host, strconv.Itoa(target.Port))
	clientOptions := options.Client().SetHosts([]string{address}).SetDirect(true).
		SetAppName("DbSphere").SetConnectTimeout(3 * time.Second).SetServerSelectionTimeout(4 * time.Second).
		SetTimeout(3 * time.Second).SetRetryReads(false)
	if target.Username != "" {
		clientOptions.SetAuth(options.Credential{AuthSource: target.Database, Username: target.Username, Password: password})
	}
	if target.SSLMode == "require" {
		config := &tls.Config{MinVersion: tls.VersionTLS12, ServerName: target.Host}
		if path := os.Getenv("DBSPHERE_MONGODB_CA_FILE"); path != "" {
			pem, err := os.ReadFile(path)
			roots := x509.NewCertPool()
			if err != nil || !roots.AppendCertsFromPEM(pem) {
				return collectoradapter.Snapshot{}, ErrMongoDBTLS
			}
			config.RootCAs = roots
		}
		clientOptions.SetTLSConfig(config)
	}
	client, err := mongo.Connect(clientOptions)
	if err != nil {
		return collectoradapter.Snapshot{}, err
	}
	defer func() {
		closeCtx, closeCancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
		defer closeCancel()
		_ = client.Disconnect(closeCtx)
	}()
	admin := client.Database("admin")
	read := func(command bson.D, result any) error {
		return admin.RunCommand(ctx, command, options.RunCmd().SetReadPreference(readpref.Nearest())).Decode(result)
	}
	var hello struct {
		Message    string `bson:"msg"`
		SetName    string `bson:"setName"`
		Address    string `bson:"me"`
		Primary    bool   `bson:"isWritablePrimary"`
		Secondary  bool   `bson:"secondary"`
		ReplicaSet bool   `bson:"isreplicaset"`
	}
	if err := read(bson.D{{Key: "hello", Value: 1}}, &hello); err != nil {
		return collectoradapter.Snapshot{}, err
	}
	var info struct {
		Version string `bson:"version"`
	}
	if err := read(bson.D{{Key: "buildInfo", Value: 1}}, &info); err != nil {
		return collectoradapter.Snapshot{}, err
	}
	version := mongoDBVersion.FindStringSubmatch(info.Version)
	if hello.Message == "isdbgrid" || len(version) != 2 {
		return collectoradapter.Snapshot{}, ErrMongoDBVersion
	}
	patch, _ := strconv.Atoi(version[1])
	encrypted := target.SSLMode == "require"
	report := collectoradapter.Report{
		Contract: collectoradapter.ContractVersion, Engine: "mongodb", Product: "MongoDB", Profile: "mongodb-8.0",
		Version: 80000 + patch, Role: "standalone",
		Transport: collectoradapter.Transport{ReadOnly: true, Encrypted: encrypted, Verified: encrypted},
		Signals:   []collectoradapter.Signal{{Key: "server", Source: "hello / buildInfo", Status: "ok"}},
	}
	detail := MongoDBMetrics{Version: info.Version, ReplicaSet: hello.SetName, Address: hello.Address, Members: []MongoDBMember{}}
	if hello.SetName != "" || hello.ReplicaSet {
		report.Role = "replica"
		if hello.Primary {
			report.Role = "primary"
		} else if hello.Secondary {
			report.Role = "secondary"
		}
	}
	var status struct {
		Connections *MongoDBConnections `bson:"connections"`
		Operations  *MongoDBOperations  `bson:"opcounters"`
		WiredTiger  struct {
			Cache *MongoDBCache `bson:"cache"`
		} `bson:"wiredTiger"`
	}
	err = read(bson.D{{Key: "serverStatus", Value: 1}, {Key: "metrics", Value: 0}, {Key: "locks", Value: 0}}, &status)
	report.Signals = append(report.Signals, MongoDBSignal("mongodbServerStatus", "serverStatus", err))
	if err == nil {
		detail.Connections, detail.Operations, detail.Cache = status.Connections, status.Operations, status.WiredTiger.Cache
		if status.WiredTiger.Cache == nil {
			report.Signals = append(report.Signals, collectoradapter.Signal{Key: "mongodbCache", Source: "serverStatus.wiredTiger.cache", Status: "unavailable"})
		}
	}
	if report.Role != "standalone" {
		collectMongoDBReplica(read, &detail, &report)
	}
	return collectoradapter.Snapshot{Report: report, Metrics: map[string]any{
		"mongodb": detail, "version_num": report.Version, "role": report.Role,
	}}, nil
}

func collectMongoDBReplica(read func(bson.D, any) error, detail *MongoDBMetrics, report *collectoradapter.Report) {
	var status struct {
		Set     string          `bson:"set"`
		Date    *time.Time      `bson:"date"`
		Term    *int64          `bson:"term"`
		Members []MongoDBMember `bson:"members"`
	}
	err := read(bson.D{{Key: "replSetGetStatus", Value: 1}}, &status)
	signal := MongoDBSignal("mongodbReplicaStatus", "replSetGetStatus", err)
	if err == nil {
		if status.Set == "" || status.Set != detail.ReplicaSet || status.Date == nil || status.Term == nil || len(status.Members) == 0 {
			signal.Status, signal.Reason = "unavailable", "副本集观测缺少成员、任期或采样时间"
		} else {
			detail.ObservedAt, detail.Members = status.Date, status.Members
			detail.Term = strconv.FormatInt(*status.Term, 10)
			setMongoDBLag(detail)
		}
	}
	report.Signals = append(report.Signals, signal)
	var replica struct {
		Config struct {
			Name     string `bson:"_id"`
			Settings struct {
				ID bson.ObjectID `bson:"replicaSetId"`
			} `bson:"settings"`
		} `bson:"config"`
	}
	err = read(bson.D{{Key: "replSetGetConfig", Value: 1}}, &replica)
	identity := MongoDBSignal("mongodbReplicaIdentity", "replSetGetConfig.settings.replicaSetId", err)
	if err == nil {
		if replica.Config.Name == "" || replica.Config.Name != detail.ReplicaSet || replica.Config.Settings.ID.IsZero() {
			identity.Status, identity.Reason = "unavailable", "副本集 ID 缺失或名称与接入身份不一致"
		} else {
			detail.ReplicaID = replica.Config.Settings.ID.Hex()
		}
	}
	report.Signals = append(report.Signals, identity)
}

func setMongoDBLag(detail *MongoDBMetrics) {
	var primary *MongoDBMember
	for i := range detail.Members {
		member := &detail.Members[i]
		if member.State == "PRIMARY" && member.Health == 1 {
			if primary != nil {
				return
			}
			primary = member
		}
	}
	if primary == nil {
		return
	}
	detail.Primary = primary.Address
	if primary.AppliedAt == nil || primary.AppliedAt.Unix() <= 0 {
		return
	}
	for i := range detail.Members {
		member := &detail.Members[i]
		if member.State == "SECONDARY" && member.Health == 1 && member.AppliedAt != nil && member.AppliedAt.Unix() > 0 {
			lag := max(primary.AppliedAt.Sub(*member.AppliedAt).Seconds(), 0)
			member.LagSeconds = &lag
		}
	}
}

func MongoDBSignal(key, source string, err error) collectoradapter.Signal {
	signal := collectoradapter.Signal{Key: key, Source: source, Status: "ok"}
	if err == nil {
		return signal
	}
	signal.Status, signal.Reason = "unavailable", "MongoDB 观测命令失败"
	var command mongo.CommandError
	if errors.As(err, &command) {
		signal.Reason = "MongoDB 错误 " + strconv.Itoa(int(command.Code))
		if command.Code == 13 || command.Code == 18 {
			signal.Status = "limited_permissions"
		}
	}
	return signal
}
