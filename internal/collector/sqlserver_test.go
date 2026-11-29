package collector

import (
	"context"
	"errors"
	"testing"

	"github.com/microsoft/go-mssqldb/msdsn"
)

func TestSQLServerRequiresVerifiedTLS(t *testing.T) {
	password := "w&encrypt=false@:/%#?"
	target := Target{Host: "2001:db8::10", Port: 1433, Database: "qa;test&encrypt=false", Username: "qa@example"}
	config, err := msdsn.Parse(sqlServerURL(target, password))
	if err != nil {
		t.Fatal(err)
	}
	if config.Host != target.Host || config.Port != uint64(target.Port) || config.Database != target.Database ||
		config.User != target.Username || config.Password != password || config.Encryption != msdsn.EncryptionRequired ||
		config.TLSConfig == nil || config.TLSConfig.InsecureSkipVerify || config.TLSConfig.ServerName != target.Host {
		t.Fatal("SQL Server configuration did not preserve endpoint credentials and verified TLS")
	}
	if _, err := (SQLServerAdapter{}).Collect(context.Background(), target, password); !errors.Is(err, ErrSQLServerTLS) {
		t.Fatalf("unencrypted mode: %v", err)
	}
}
