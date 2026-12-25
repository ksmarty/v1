package extensions

import (
	"strings"
	"testing"
)

// session-resume ships as a builtin so every install can hand a long command
// to the background and be resumed with its result.
func TestSessionResumeBuiltinIsBundled(t *testing.T) {
	b := FindBuiltin("session-resume")
	if b == nil {
		t.Fatal("session-resume is not a bundled builtin")
	}
	if !b.Extension.Builtin {
		t.Fatal("session-resume is not marked as a builtin")
	}
	if !b.Extension.Enabled {
		t.Fatal("session-resume is not enabled by default")
	}
	if b.Extension.Version == "" || b.Extension.Changelog == "" {
		t.Fatalf("session-resume is missing version or changelog: %+v", b.Extension)
	}
	for _, want := range []string{
		`const TOOL_NAME = "resume_command";`,
		"tasks: [sessionResumeTask]",
		"runtime.conversation(",
		`whenBusy: "followUp"`,
	} {
		if !strings.Contains(b.Source, want) {
			t.Fatalf("session-resume source is missing %q", want)
		}
	}
}
