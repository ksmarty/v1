package server

import (
	"encoding/json"
	"testing"

	"v1/internal/config"
	"v1/internal/store"
)

func newPromptTestServer(t *testing.T) (*Server, *store.Project, string) {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	s := New(config.Config{DataDir: t.TempDir(), AuthDisabled: true}, st)
	p := &store.Project{ID: store.NewID(), Name: "prompts", Path: t.TempDir()}
	if err := s.st.CreateProject(p); err != nil {
		t.Fatal(err)
	}
	return s, p, "user-1"
}

// A turn runs the most specific prompt available: the project's own choice,
// then the account's active prompt, then the legacy single override.
func TestSystemPromptResolutionOrder(t *testing.T) {
	s, project, user := newPromptTestServer(t)
	library := `[{"id":"strict","name":"Strict","content":"STRICT PROMPT"},{"id":"loose","name":"Loose","content":"LOOSE PROMPT"}]`
	if err := s.st.SetUserSetting(user, keyPrompts, library); err != nil {
		t.Fatal(err)
	}

	// Only the legacy override set: it is what runs.
	if err := s.st.SetUserSetting(user, keySystemPrompt, "LEGACY"); err != nil {
		t.Fatal(err)
	}
	if got := s.systemPromptForProject(user, project); got != "LEGACY" {
		t.Fatalf("with no active prompt, got %q, want the legacy override", got)
	}

	// An active prompt beats the legacy override.
	if err := s.st.SetUserSetting(user, keyActivePromptID, "strict"); err != nil {
		t.Fatal(err)
	}
	if got := s.systemPromptForProject(user, project); got != "STRICT PROMPT" {
		t.Fatalf("active prompt = %q, want STRICT PROMPT", got)
	}

	// The project's own choice beats everything, and leaves the account alone.
	if err := s.st.UpdateProjectPrompt(project.ID, "loose"); err != nil {
		t.Fatal(err)
	}
	stored, err := s.st.GetProject(project.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got := s.systemPromptForProject(user, stored); got != "LOOSE PROMPT" {
		t.Fatalf("project prompt = %q, want LOOSE PROMPT", got)
	}
	if active, _ := s.userSetting(user, keyActivePromptID); active != "strict" {
		t.Fatalf("the project override changed the account default to %q", active)
	}

	// A project pointing at a deleted prompt falls back instead of failing the
	// turn.
	if err := s.st.UpdateProjectPrompt(project.ID, "gone"); err != nil {
		t.Fatal(err)
	}
	stored, err = s.st.GetProject(project.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got := s.systemPromptForProject(user, stored); got != "STRICT PROMPT" {
		t.Fatalf("dangling prompt = %q, want the active one", got)
	}
}

func TestSavePromptsValidatesAndNormalizes(t *testing.T) {
	s, _, _ := newPromptTestServer(t)

	clean := normalizePrompts([]systemPrompt{
		{Name: "Bulk Editing", Content: "  be careful  "},
		{ID: "dup", Name: "Dup", Content: "one"},
		{ID: "dup", Name: "Dup again", Content: "two"},
		{ID: "empty", Name: "Empty", Content: "   "},
	})
	if len(clean) != 2 {
		t.Fatalf("kept %d prompts, want 2 (a duplicate id and an empty body are dropped)", len(clean))
	}
	if clean[0].ID != "bulk-editing" || clean[0].Name != "Bulk Editing" || clean[0].Content != "be careful" {
		t.Fatalf("first prompt = %+v", clean[0])
	}
	if !hasPrompt(clean, "dup") || hasPrompt(clean, "missing") {
		t.Fatalf("active check = %+v", clean)
	}

	// The library round-trips through the store the turn path reads.
	raw, err := json.Marshal(clean)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.st.SetUserSetting("user-1", keyPrompts, string(raw)); err != nil {
		t.Fatal(err)
	}
	if got := s.promptsFor("user-1"); len(got) != 2 || got[1].Content != "one" {
		t.Fatalf("stored library = %+v", got)
	}
}
