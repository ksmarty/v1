package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"v1/internal/credentials"
)

func credentialRequest(t *testing.T, s *Server, cookie, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Cookie", cookieHeader(cookie))
	rr := httptest.NewRecorder()
	s.Handler().ServeHTTP(rr, req)
	return rr
}

// Credentials live in the per-user global library; project endpoints expose
// only metadata and effective toggles, never the secret value.
func TestCredentialsAPIAndProjectToggles(t *testing.T) {
	s, adminCookie, aliceCookie := newAuthServer(t)

	// Create a project owned by the admin.
	rr := credentialRequest(t, s, adminCookie, "POST", "/api/projects", `{"name":"creds"}`)
	if rr.Code != http.StatusOK && rr.Code != http.StatusCreated {
		t.Fatalf("create project = %d: %s", rr.Code, rr.Body.String())
	}
	var project struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &project); err != nil {
		t.Fatal(err)
	}

	save := credentialRequest(t, s, adminCookie, "PUT", "/api/credentials", `{"credentials":[
		{"name":"GitHub token","value":"ghp_secretvalue123","autoEnabled":false},
		{"name":"Service API","value":"sk-livekey000000000000000000000000","autoEnabled":true}
	]}`)
	if save.Code != http.StatusOK {
		t.Fatalf("save credentials = %d: %s", save.Code, save.Body.String())
	}
	var saved struct {
		Credentials []credentials.Credential `json:"credentials"`
	}
	if err := json.Unmarshal(save.Body.Bytes(), &saved); err != nil {
		t.Fatal(err)
	}
	if len(saved.Credentials) != 2 {
		t.Fatalf("saved %d credentials, want 2", len(saved.Credentials))
	}
	if saved.Credentials[0].Env != "GITHUB_TOKEN" || saved.Credentials[1].Env != "SERVICE_API" {
		t.Fatalf("normalized envs = %+v", saved.Credentials)
	}

	// Alice has her own empty global library.
	aliceGet := credentialRequest(t, s, aliceCookie, "GET", "/api/credentials", "")
	if aliceGet.Code != http.StatusOK {
		t.Fatalf("alice get credentials = %d", aliceGet.Code)
	}
	var aliceLib struct {
		Credentials []credentials.Credential `json:"credentials"`
	}
	if err := json.Unmarshal(aliceGet.Body.Bytes(), &aliceLib); err != nil {
		t.Fatal(err)
	}
	if len(aliceLib.Credentials) != 0 {
		t.Fatalf("alice saw %d credentials", len(aliceLib.Credentials))
	}

	// Project endpoint reports metadata and never the value.
	projGet := credentialRequest(t, s, adminCookie, "GET", "/api/projects/"+project.ID+"/credentials", "")
	if projGet.Code != http.StatusOK {
		t.Fatalf("get project credentials = %d: %s", projGet.Code, projGet.Body.String())
	}
	if strings.Contains(projGet.Body.String(), "ghp_secretvalue123") || strings.Contains(projGet.Body.String(), "sk-livekey") {
		t.Fatalf("project credentials leaked a secret: %s", projGet.Body.String())
	}
	var proj struct {
		Credentials []ProjectCredentialJSON `json:"credentials"`
	}
	if err := json.Unmarshal(projGet.Body.Bytes(), &proj); err != nil {
		t.Fatal(err)
	}
	if len(proj.Credentials) != 2 || proj.Credentials[0].Enabled || !proj.Credentials[1].Enabled {
		t.Fatalf("initial project credentials = %+v", proj.Credentials)
	}

	// Override both relative to the global auto defaults.
	toggle := credentialRequest(t, s, adminCookie, "PUT", "/api/projects/"+project.ID+"/credentials",
		`{"toggles":{"github-token":true,"service-api":false}}`)
	if toggle.Code != http.StatusOK {
		t.Fatalf("save project toggles = %d: %s", toggle.Code, toggle.Body.String())
	}
	stored, err := s.st.GetProject(project.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(stored.CredentialToggles) != 2 || !stored.CredentialToggles["github-token"] || stored.CredentialToggles["service-api"] {
		t.Fatalf("stored toggles = %+v", stored.CredentialToggles)
	}

	// Toggling back to the global default drops the override so later global
	// auto-enable changes still reach the project.
	reset := credentialRequest(t, s, adminCookie, "PUT", "/api/projects/"+project.ID+"/credentials",
		`{"toggles":{"github-token":false,"service-api":true}}`)
	if reset.Code != http.StatusOK {
		t.Fatalf("reset project toggles = %d: %s", reset.Code, reset.Body.String())
	}
	stored, err = s.st.GetProject(project.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(stored.CredentialToggles) != 0 {
		t.Fatalf("overrides matching the default were kept: %+v", stored.CredentialToggles)
	}
}

type ProjectCredentialJSON struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Env         string `json:"env"`
	AutoEnabled bool   `json:"autoEnabled"`
	Enabled     bool   `json:"enabled"`
}
