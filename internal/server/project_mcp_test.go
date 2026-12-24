package server

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func TestProjectMCPTogglesOverrideGlobalDefault(t *testing.T) {
	s, adminCookie, _ := newAuthServer(t)
	rr := credentialRequest(t, s, adminCookie, "POST", "/api/projects", `{"name":"mcp"}`)
	if rr.Code != http.StatusOK && rr.Code != http.StatusCreated {
		t.Fatalf("create project = %d: %s", rr.Code, rr.Body.String())
	}
	var project struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &project); err != nil {
		t.Fatal(err)
	}
	if err := s.st.SetSetting(keyMCP, `[
		{"id":"alpha","name":"Alpha","command":"true","enabled":true},
		{"id":"beta","name":"Beta","url":"https://example.test/mcp","enabled":false}
	]`); err != nil {
		t.Fatal(err)
	}

	get := credentialRequest(t, s, adminCookie, "GET", "/api/projects/"+project.ID+"/mcp", "")
	if get.Code != http.StatusOK {
		t.Fatalf("get project mcp = %d: %s", get.Code, get.Body.String())
	}
	var listed struct {
		Servers []map[string]any `json:"servers"`
	}
	if err := json.Unmarshal(get.Body.Bytes(), &listed); err != nil {
		t.Fatal(err)
	}
	if len(listed.Servers) != 2 ||
		listed.Servers[0]["enabled"] != true ||
		listed.Servers[1]["enabled"] != false ||
		listed.Servers[1]["type"] != "http" {
		t.Fatalf("initial project mcp = %+v", listed.Servers)
	}

	put := credentialRequest(t, s, adminCookie, "PUT", "/api/projects/"+project.ID+"/mcp",
		`{"toggles":{"alpha":false,"beta":true}}`)
	if put.Code != http.StatusOK {
		t.Fatalf("save project mcp = %d: %s", put.Code, put.Body.String())
	}
	stored, err := s.st.GetProject(project.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(stored.McpToggles) != 2 || stored.McpToggles["alpha"] || !stored.McpToggles["beta"] {
		t.Fatalf("stored mcp toggles = %+v", stored.McpToggles)
	}

	// Toggling back to the global default drops the override.
	reset := credentialRequest(t, s, adminCookie, "PUT", "/api/projects/"+project.ID+"/mcp",
		`{"toggles":{"alpha":true,"beta":false}}`)
	if reset.Code != http.StatusOK {
		t.Fatalf("reset project mcp = %d: %s", reset.Code, reset.Body.String())
	}
	stored, err = s.st.GetProject(project.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(stored.McpToggles) != 0 {
		t.Fatalf("overrides matching the default were kept: %+v", stored.McpToggles)
	}

	// Unknown server ids are ignored.
	if r := credentialRequest(t, s, adminCookie, "PUT", "/api/projects/"+project.ID+"/mcp",
		`{"toggles":{"nope":false}}`); r.Code != http.StatusOK || strings.Contains(r.Body.String(), "nope") {
		t.Fatalf("unknown mcp toggle = %d: %s", r.Code, r.Body.String())
	}
}
