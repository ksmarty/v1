package preview

import (
	"os"
	"path/filepath"
	"testing"
)

func TestClearViteLocks(t *testing.T) {
	dir := t.TempDir()
	lockDir := filepath.Join(dir, "node_modules", ".vite", "lock")
	if err := os.MkdirAll(lockDir, 0o755); err != nil {
		t.Fatal(err)
	}
	lock := filepath.Join(lockDir, "abc.json")
	if err := os.WriteFile(lock, []byte(`{"pid":123}`), 0o644); err != nil {
		t.Fatal(err)
	}
	clearViteLocks(dir)
	if _, err := os.Stat(lock); !os.IsNotExist(err) {
		t.Fatalf("lock file still exists: %v", err)
	}
	// Missing lock directory is not an error.
	clearViteLocks(t.TempDir())
}

func TestIsStaleViteDev(t *testing.T) {
	cases := []struct {
		args []string
		want bool
	}{
		{[]string{"node", "/p/node_modules/.bin/vite", "--port", "4100", "--host", "127.0.0.1"}, true},
		{[]string{"node", "/p/node_modules/vite/bin/vite.js", "--port=4101"}, true},
		{[]string{"node", "/p/node_modules/.bin/vite", "build"}, false},
		{[]string{"node", "/p/scripts/dev.mjs", "--port", "4100"}, false},
	}
	for _, c := range cases {
		if got := isStaleViteDev(c.args); got != c.want {
			t.Errorf("isStaleViteDev(%v) = %v, want %v", c.args, got, c.want)
		}
	}
}
