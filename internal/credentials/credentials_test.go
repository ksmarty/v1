package credentials

import "testing"

func TestNormalizeDerivesEnvAndDropsEmptyValues(t *testing.T) {
	clean := Normalize([]Credential{
		{Name: "GitHub token", Value: "ghp_secret", AutoEnabled: true},
		{Name: "API key", Value: "sk_secret"},
		{Name: "Same env", Env: "API_KEY", Value: "v2"},
		{Name: "Empty", Value: "   "},
		{Name: "Bad env", Env: "not valid", Value: "v3"},
	})
	if len(clean) != 4 {
		t.Fatalf("kept %d credentials, want 4", len(clean))
	}
	if clean[0].Env != "GITHUB_TOKEN" || clean[0].ID != "github-token" || !clean[0].AutoEnabled {
		t.Fatalf("first credential = %+v", clean[0])
	}
	if clean[1].ID != "api-key" || clean[2].ID != "same-env" {
		t.Fatalf("ids should derive from names without positional suffixes: %q, %q", clean[1].ID, clean[2].ID)
	}
	if clean[1].Env != "API_KEY" {
		t.Fatalf("API key env = %q", clean[1].Env)
	}
	if clean[2].Env != "API_KEY_2" {
		t.Fatalf("duplicate env = %q, want API_KEY_2", clean[2].Env)
	}
	if clean[3].Env != "BAD_ENV" {
		t.Fatalf("invalid env normalized to %q", clean[3].Env)
	}
}

func TestEnabledPrefersProjectToggleOverAuto(t *testing.T) {
	list := []Credential{
		{ID: "a", Name: "A", Value: "value-a", Env: "A", AutoEnabled: true},
		{ID: "b", Name: "B", Value: "value-b", Env: "B", AutoEnabled: false},
		{ID: "c", Name: "C", Value: "value-c", Env: "C", AutoEnabled: true},
	}
	got := Enabled(list, map[string]bool{"a": false, "b": true})
	names := map[string]bool{}
	for _, c := range got {
		names[c.ID] = true
	}
	if len(got) != 2 || !names["b"] || !names["c"] || names["a"] {
		t.Fatalf("enabled = %+v", got)
	}
}

func TestTogglesRoundTrip(t *testing.T) {
	raw, err := EncodeToggles(map[string]bool{"a": false, "b": true})
	if err != nil {
		t.Fatal(err)
	}
	got := ParseToggles(raw)
	if len(got) != 2 || got["a"] || !got["b"] {
		t.Fatalf("round trip = %+v", got)
	}
	if raw, err := EncodeToggles(nil); err != nil || raw != "" {
		t.Fatalf("empty toggles = %q, %v", raw, err)
	}
	if len(ParseToggles("")) != 0 {
		t.Fatal("empty toggles should parse to an empty map")
	}
}
