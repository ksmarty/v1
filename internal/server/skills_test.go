package server

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func TestProjectSkillTogglesOverrideGlobalDefault(t *testing.T) {
	s, adminCookie, _ := newAuthServer(t)
	rr := credentialRequest(t, s, adminCookie, "POST", "/api/projects", `{"name":"skills"}`)
	if rr.Code != http.StatusOK && rr.Code != http.StatusCreated {
		t.Fatalf("create project = %d: %s", rr.Code, rr.Body.String())
	}
	var project struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &project); err != nil {
		t.Fatal(err)
	}
	if err := s.st.SetSetting(keySkills, `[
		{"id":"alpha","name":"Alpha","dir":"alpha","enabled":true},
		{"id":"beta","name":"Beta","dir":"beta","enabled":false}
	]`); err != nil {
		t.Fatal(err)
	}

	get := credentialRequest(t, s, adminCookie, "GET", "/api/projects/"+project.ID+"/skills", "")
	if get.Code != http.StatusOK {
		t.Fatalf("get project skills = %d: %s", get.Code, get.Body.String())
	}
	var listed struct {
		Skills []map[string]any `json:"skills"`
	}
	if err := json.Unmarshal(get.Body.Bytes(), &listed); err != nil {
		t.Fatal(err)
	}
	if len(listed.Skills) != 2 || listed.Skills[0]["enabled"] != true || listed.Skills[1]["enabled"] != false {
		t.Fatalf("initial project skills = %+v", listed.Skills)
	}

	put := credentialRequest(t, s, adminCookie, "PUT", "/api/projects/"+project.ID+"/skills",
		`{"toggles":{"alpha":false,"beta":true}}`)
	if put.Code != http.StatusOK {
		t.Fatalf("save project skills = %d: %s", put.Code, put.Body.String())
	}
	stored, err := s.st.GetProject(project.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(stored.SkillToggles) != 2 || stored.SkillToggles["alpha"] || !stored.SkillToggles["beta"] {
		t.Fatalf("stored skill toggles = %+v", stored.SkillToggles)
	}

	// Toggling back to the global default drops the override.
	reset := credentialRequest(t, s, adminCookie, "PUT", "/api/projects/"+project.ID+"/skills",
		`{"toggles":{"alpha":true,"beta":false}}`)
	if reset.Code != http.StatusOK {
		t.Fatalf("reset project skills = %d: %s", reset.Code, reset.Body.String())
	}
	stored, err = s.st.GetProject(project.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(stored.SkillToggles) != 0 {
		t.Fatalf("overrides matching the default were kept: %+v", stored.SkillToggles)
	}

	// Unknown skill ids are ignored.
	if r := credentialRequest(t, s, adminCookie, "PUT", "/api/projects/"+project.ID+"/skills",
		`{"toggles":{"nope":false}}`); r.Code != http.StatusOK || strings.Contains(r.Body.String(), "nope") {
		t.Fatalf("unknown skill toggle = %d: %s", r.Code, r.Body.String())
	}
}
