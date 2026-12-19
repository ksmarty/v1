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

func TestEffectiveMergesProjectCredentialsAndOverridesEnv(t *testing.T) {
	globals := []Credential{
		{ID: "api", Name: "API", Value: "global", Env: "API_KEY", AutoEnabled: true},
		{ID: "other", Name: "Other", Value: "other", Env: "OTHER_KEY", AutoEnabled: false},
	}
	project := []Credential{
		{ID: "p-api", Name: "Project API", Value: "project", Env: "API_KEY", Project: true},
		{ID: "p-off", Name: "Off", Value: "off", Env: "OFF_KEY", Project: true, Disabled: true},
		{ID: "p-local", Name: "Local", Value: "local", Env: "LOCAL_KEY", Project: true},
	}
	got := Effective(globals, map[string]bool{"other": true}, project)
	byEnv := map[string]Credential{}
	for _, c := range got {
		byEnv[c.Env] = c
	}
	if len(got) != 3 {
		t.Fatalf("effective = %+v", got)
	}
	if byEnv["API_KEY"].Value != "project" || !byEnv["API_KEY"].Project {
		t.Fatalf("project credential did not override global env: %+v", byEnv["API_KEY"])
	}
	if byEnv["OTHER_KEY"].Value != "other" || byEnv["LOCAL_KEY"].Value != "local" {
		t.Fatalf("missing effective credentials: %+v", byEnv)
	}
	if _, ok := byEnv["OFF_KEY"]; ok {
		t.Fatal("disabled project credential should not be effective")
	}
}
