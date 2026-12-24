package skills

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The marketplace moved to GET /api/v1/skills/search and its payload changed
// shape: the repository lives in `githubUrl` (a tree URL) instead of a separate
// `route` object. Pinned here against a recorded response, because a wrong
// endpoint is not a compile error — it surfaced as a 502 in the Skills tab after
// Cloudflare started rejecting the retired path.
func TestSearchParsesTheV1Payload(t *testing.T) {
	var gotPath, gotQuery string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotQuery = r.URL.RawQuery
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(`{
			"success": true,
			"data": {
				"skills": [
					{
						"id": "openclaw-openclaw-skills-nano-pdf-skill-md",
						"name": "nano-pdf",
						"author": "openclaw",
						"description": "Edit PDFs with natural-language instructions.",
						"contentLanguage": "en",
						"githubUrl": "https://github.com/openclaw/openclaw/tree/main/skills/nano-pdf",
						"skillUrl": "https://skillsmp.com/creators/openclaw/openclaw/skills-nano-pdf",
						"stars": 395109,
						"updatedAt": 1779015027
					},
					{
						"id": "plain-repo",
						"name": "plain",
						"githubUrl": "https://github.com/acme/plain",
						"skillUrl": "https://skillsmp.com/creators/acme/plain/x"
					}
				]
			}
		}`))
	}))
	defer server.Close()

	got, err := search(context.Background(), server.URL, "nano pdf", 5)
	if err != nil {
		t.Fatalf("search: %v", err)
	}
	if gotPath != "/api/v1/skills/search" {
		t.Fatalf("path = %q, want /api/v1/skills/search", gotPath)
	}
	if gotQuery != "q=nano+pdf&limit=5" {
		t.Fatalf("query = %q, want q=nano+pdf&limit=5", gotQuery)
	}
	if len(got) != 2 {
		t.Fatalf("got %d skills, want 2", len(got))
	}
	first := got[0]
	if first.ID != "openclaw-openclaw-skills-nano-pdf-skill-md" || first.Name != "nano-pdf" ||
		first.Author != "openclaw" || first.Stars != 395109 {
		t.Fatalf("metadata came through wrong: %+v", first)
	}
	if first.Owner != "openclaw" || first.Repo != "openclaw" {
		t.Fatalf("owner/repo = %q/%q, want openclaw/openclaw", first.Owner, first.Repo)
	}
	if first.Branch != "main" || first.SourcePath != "skills/nano-pdf" {
		t.Fatalf("branch/path = %q/%q, want main/skills/nano-pdf", first.Branch, first.SourcePath)
	}
	if first.SkillsMPURL != "https://skillsmp.com/creators/openclaw/openclaw/skills-nano-pdf" {
		t.Fatalf("skillsmp url = %q", first.SkillsMPURL)
	}

	// A repository URL with no tree path installs from the root on main.
	second := got[1]
	if second.Owner != "acme" || second.Repo != "plain" || second.Branch != "main" || second.SourcePath != "." {
		t.Fatalf("plain repository mapped wrong: %+v", second)
	}
}

func TestSearchRejectsAnErrorEnvelope(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(`{"success":false,"error":"rate limited","message":"Rate limit exceeded"}`))
	}))
	defer server.Close()

	if _, err := search(context.Background(), server.URL, "pdf", 2); err == nil {
		t.Fatal("an error envelope must not come back as an empty result set")
	} else if err.Error() != "skillsmp API error: Rate limit exceeded" {
		t.Fatalf("error = %q", err)
	}
}

func TestSearchReportsTheUpstreamStatus(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
	}))
	defer server.Close()

	if _, err := search(context.Background(), server.URL, "pdf", 2); err == nil {
		t.Fatal("a blocked request must be an error")
	} else if err.Error() != "skillsmp API error (HTTP 403)" {
		t.Fatalf("error = %q", err)
	}
}

func TestParseGitHubSource(t *testing.T) {
	cases := []struct {
		url, owner, repo, branch, path string
	}{
		{"https://github.com/openclaw/openclaw/tree/main/skills/nano-pdf", "openclaw", "openclaw", "main", "skills/nano-pdf"},
		{"https://github.com/acme/skills/tree/dev/pdf", "acme", "skills", "dev", "pdf"},
		{"https://github.com/acme/skills/tree/main", "acme", "skills", "main", ""},
		{"https://github.com/acme/skills", "acme", "skills", "", ""},
		{"https://github.com/acme/skills/", "acme", "skills", "", ""},
		// A blob URL names a file, not a location we can install a directory from.
		{"https://github.com/acme/skills/blob/main/SKILL.md", "acme", "skills", "", ""},
	}
	for _, tc := range cases {
		owner, repo, branch, path := parseGitHubSource(tc.url)
		if owner != tc.owner || repo != tc.repo || branch != tc.branch || path != tc.path {
			t.Errorf("%s → %q %q %q %q, want %q %q %q %q",
				tc.url, owner, repo, branch, path, tc.owner, tc.repo, tc.branch, tc.path)
		}
	}
}

func TestEnabledAppliesProjectOverrides(t *testing.T) {
	installed := []Skill{
		{ID: "alpha", Dir: "alpha", Name: "Alpha", Enabled: true},
		{ID: "beta", Dir: "beta", Name: "Beta", Enabled: false},
	}
	got := Enabled(installed, map[string]bool{"alpha": false, "beta": true})
	if len(got) != 1 || got[0].ID != "beta" {
		t.Fatalf("enabled = %+v, want [beta]", got)
	}
	// Without overrides the global defaults apply.
	got = Enabled(installed, nil)
	if len(got) != 1 || got[0].ID != "alpha" {
		t.Fatalf("default enabled = %+v, want [alpha]", got)
	}
}

func TestCatalogPromptListsOnlyEnabledMetadata(t *testing.T) {
	installed := []Skill{
		{ID: "alpha", Dir: "alpha", Name: "Alpha", Description: "line one\nline two", Enabled: true},
		{ID: "beta", Dir: "beta", Name: "Beta", Description: "hidden skill", Enabled: false},
	}
	got := CatalogPrompt(installed, nil)
	if !strings.Contains(got, "`alpha`") || !strings.Contains(got, "line one line two") {
		t.Fatalf("catalog missing enabled skill: %q", got)
	}
	if strings.Contains(got, "`beta`") {
		t.Fatalf("catalog leaked disabled skill: %q", got)
	}
}

func TestLoadFindsSkillAndSupportingFiles(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "demo")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte("# Demo\nDo the thing."), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("extra notes"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".hidden"), []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	got, err := Load(root, "demo")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"# Demo", "Do the thing.", "Supporting file: notes.txt", "extra notes"} {
		if !strings.Contains(got, want) {
			t.Fatalf("Load missing %q: %q", want, got)
		}
	}
	if strings.Contains(got, "secret") {
		t.Fatalf("Load included hidden file: %q", got)
	}
	if _, err := Load(root, "../secret"); err == nil {
		t.Fatal("expected path traversal to be rejected")
	}
}
