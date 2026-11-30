package collector

import (
	"testing"

	"github.com/cuipengdba/dbsphere/internal/assets"
)

func TestMySQLFamilyIdentity(t *testing.T) {
	tests := []struct {
		runtime, version, comment string
		want                      int
	}{
		{assets.RuntimeMySQL, "8.4.13", "MySQL Community Server", 80413},
		{assets.RuntimeMariaDB, "11.4.14-MariaDB", "MariaDB Server", 110414},
		{assets.RuntimeGreatSQL, "8.0.32-27", "GreatSQL, Release 27", 80032},
		{assets.RuntimeTiDB, "5.7.25-TiDB-v8.5.7", "TiDB Server", 80507},
		{assets.RuntimeMySQL, "8.4.4-5", "GreatSQL, Release 5", 0},
		{assets.RuntimeGreatSQL, "8.0.32", "MySQL Community Server", 0},
		{assets.RuntimeMariaDB, "11.4.14", "Unknown server", 0},
		{assets.RuntimeMariaDB, "11.5.1-MariaDB", "MariaDB Server", 0},
	}
	for _, test := range tests {
		report, err := mysqlFamilyIdentity(test.runtime, test.version, test.comment)
		if test.want == 0 {
			if err == nil {
				t.Errorf("%s accepted %s %s", test.runtime, test.version, test.comment)
			}
			continue
		}
		if err != nil || report.Engine != test.runtime || report.Version != test.want {
			t.Errorf("%s version %s: got %+v, %v", test.runtime, test.version, report, err)
		}
	}
}
