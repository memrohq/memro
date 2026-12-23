package connectors

import (
	"os"
	"testing"

	"github.com/memrohq/memro/server/internal/testdb"
)

func TestMain(m *testing.M) {
	os.Exit(testdb.Run(m, "connectors"))
}
