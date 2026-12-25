package extensions

import (
	_ "embed"
	"time"
)

// The source lives beside the Go package so the extension keeps normal JS
// tooling and diffs; go:embed copies it into the binary byte for byte.
//
//go:embed session-resume.js
var sessionResumeSource string

// sessionResumeBuiltin runs long commands detached from the turn and submits
// their result back into the conversation that started them. The extension
// ships a pi-durable task as well as a tool, so the wait survives a restart of
// the sidecar.
var sessionResumeBuiltin = Builtin{
	Extension: Extension{
		ID:          "session-resume",
		Name:        "session-resume",
		Description: "Run a long command in the background and resume this conversation with its result when it finishes.",
		Version:     "1.0.0",
		Changelog:   "Initial bundled version.",
		Enabled:     true,
		Builtin:     true,
		CreatedAt:   time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC),
	},
	Source: sessionResumeSource,
}
