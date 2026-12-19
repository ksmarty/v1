// Package credentials holds the user's global credential library: secrets the
// agent's shell commands can read from the environment without the values ever
// reaching a model provider.
package credentials

import (
	"encoding/json"
	"strconv"
	"strings"
)

// Credential is one stored secret. Value is the secret; Env is the environment
// variable name injected into agent commands and shown to the model (never the
// value itself).
type Credential struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Value       string `json:"value,omitempty"`
	Env         string `json:"env"`
	AutoEnabled bool   `json:"autoEnabled"`
	// Project marks a credential created inside one project rather than the
	// user's global library. Disabled lets a project-scoped credential be
	// switched off without deleting its value.
	Project  bool `json:"project,omitempty"`
	Disabled bool `json:"disabled,omitempty"`
}

// Parse decodes a stored library.
func Parse(raw string) []Credential {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var list []Credential
	if err := json.Unmarshal([]byte(raw), &list); err != nil {
		return nil
	}
	return list
}

// Encode serializes a library for user_settings.
func Encode(list []Credential) (string, error) {
	b, err := json.Marshal(list)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// Normalize cleans a submitted library: drops empty secrets, assigns ids and
// env names where missing, removes duplicate ids, and keeps env names unique.
func Normalize(list []Credential) []Credential {
	seenIDs := map[string]bool{}
	seenEnv := map[string]bool{}
	clean := make([]Credential, 0, len(list))
	for _, c := range list {
		if strings.TrimSpace(c.Value) == "" {
			continue
		}
		id := strings.TrimSpace(c.ID)
		if id == "" {
			base := slug(c.Name)
			id = base
			for n := 2; seenIDs[id]; n++ {
				id = base + "-" + strconv.Itoa(n)
			}
		}
		if seenIDs[id] {
			continue
		}
		seenIDs[id] = true
		name := strings.TrimSpace(c.Name)
		if name == "" {
			name = id
		}
		env := normalizeEnv(c.Env, name)
		base := env
		for n := 2; seenEnv[env]; n++ {
			env = base + "_" + strconv.Itoa(n)
		}
		seenEnv[env] = true
		clean = append(clean, Credential{
			ID:          id,
			Name:        name,
			Value:       c.Value,
			Env:         env,
			AutoEnabled: c.AutoEnabled,
			Project:     c.Project,
			Disabled:    c.Disabled,
		})
	}
	return clean
}

// Enabled returns the credentials available in a project. An explicit project
// toggle wins over the global AutoEnabled default.
func Enabled(list []Credential, toggles map[string]bool) []Credential {
	out := make([]Credential, 0, len(list))
	for _, c := range list {
		if strings.TrimSpace(c.Value) == "" {
			continue
		}
		on := c.AutoEnabled
		if v, ok := toggles[c.ID]; ok {
			on = v
		}
		if on {
			out = append(out, c)
		}
	}
	return out
}

// NormalizeProject cleans a submitted list of project-scoped credentials and
// gives each one a project-prefixed id so it can never collide with a global
// credential id.
func NormalizeProject(list []Credential) []Credential {
	clean := Normalize(list)
	seen := map[string]bool{}
	for i := range clean {
		clean[i].Project = true
		id := strings.TrimSpace(clean[i].ID)
		if !strings.HasPrefix(id, "p-") {
			id = "p-" + slug(clean[i].Name)
		}
		base := id
		for n := 2; seen[id]; n++ {
			id = base + "-" + strconv.Itoa(n)
		}
		seen[id] = true
		clean[i].ID = id
	}
	return clean
}

// EnabledProject returns the active project-scoped credentials.
func EnabledProject(list []Credential) []Credential {
	out := make([]Credential, 0, len(list))
	for _, c := range list {
		if c.Disabled || strings.TrimSpace(c.Value) == "" {
			continue
		}
		c.Project = true
		out = append(out, c)
	}
	return out
}

// Effective resolves the full credential set for one project: global
// credentials enabled by the project's toggle overrides, plus the project's own
// enabled credentials. A project credential with the same environment variable
// name overrides the global one.
func Effective(globals []Credential, toggles map[string]bool, project []Credential) []Credential {
	out := Enabled(globals, toggles)
	byEnv := make(map[string]int, len(out))
	for i, c := range out {
		byEnv[c.Env] = i
	}
	for _, c := range EnabledProject(project) {
		if i, ok := byEnv[c.Env]; ok {
			out[i] = c
			continue
		}
		byEnv[c.Env] = len(out)
		out = append(out, c)
	}
	return out
}

// ParseToggles decodes a project's saved toggle map.
func ParseToggles(raw string) map[string]bool {
	if strings.TrimSpace(raw) == "" {
		return map[string]bool{}
	}
	var m map[string]bool
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		return map[string]bool{}
	}
	if m == nil {
		m = map[string]bool{}
	}
	return m
}

// EncodeToggles serializes a project's toggle map for the projects table.
func EncodeToggles(m map[string]bool) (string, error) {
	if len(m) == 0 {
		return "", nil
	}
	b, err := json.Marshal(m)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// normalizeEnv turns a name into a valid environment variable name. An explicit
// env that is already valid is kept; otherwise it is derived from the name.
func normalizeEnv(env, name string) string {
	if validEnv(env) {
		return env
	}
	var b strings.Builder
	prevUnderscore := false
	for _, r := range strings.ToUpper(name) {
		switch {
		case r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
			b.WriteRune(r)
			prevUnderscore = false
		default:
			if !prevUnderscore && b.Len() > 0 {
				b.WriteByte('_')
				prevUnderscore = true
			}
		}
	}
	out := strings.Trim(b.String(), "_")
	if out == "" {
		out = "CREDENTIAL"
	}
	if out[0] >= '0' && out[0] <= '9' {
		out = "CRED_" + out
	}
	return out
}

func validEnv(s string) bool {
	if s == "" {
		return false
	}
	for i, r := range s {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r == '_' || (i > 0 && r >= '0' && r <= '9') {
			continue
		}
		return false
	}
	return true
}

func slug(name string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(name) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		case r == ' ' || r == '-' || r == '_':
			b.WriteRune('-')
		}
	}
	id := strings.Trim(b.String(), "-")
	if id == "" {
		id = "credential"
	}
	return id
}
