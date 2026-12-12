package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Vercel is per-project with an Auto/Always/Never selector: a fresh project
// starts in Auto (no vercel.json, so no button), Never refuses the deploy
// endpoints with 403, and Always lets them through (they then fail later on
// the missing token). The Go zero value resolves to Auto, so this also guards
// against a code path forgetting to set the field.
func TestProjectVercelIsOptIn(t *testing.T) {
	s, adminCookie, _ := newAuthServer(t)

	create := func(name string) string {
		req := httptest.NewRequest("POST", "/api/projects", strings.NewReader(`{"name":"`+name+`"}`))
		req.Header.Set("Cookie", cookieHeader(adminCookie))
		rr := httptest.NewRecorder()
		s.Handler().ServeHTTP(rr, req)
		if rr.Code != http.StatusOK && rr.Code != http.StatusCreated {
			t.Fatalf("create project = %d, body %s", rr.Code, rr.Body.String())
		}
		var created struct {
			ID            string `json:"id"`
			VercelEnabled bool   `json:"vercelEnabled"`
			VercelMode    string `json:"vercelMode"`
		}
		if err := json.Unmarshal(rr.Body.Bytes(), &created); err != nil {
			t.Fatal(err)
		}
		if created.VercelEnabled {
			t.Fatalf("new project %s must start with no effective Vercel (auto, no vercel.json)", name)
		}
		if created.VercelMode != "auto" {
			t.Fatalf("new project %s starts with vercelMode %q, want auto", name, created.VercelMode)
		}
		return created.ID
	}
	id := create("vercel-opt-in")

	deploy := func() int {
		req := httptest.NewRequest("POST", "/api/projects/"+id+"/vercel/deploy", strings.NewReader(`{}`))
		req.Header.Set("Cookie", cookieHeader(adminCookie))
		rr := httptest.NewRecorder()
		s.Handler().ServeHTTP(rr, req)
		return rr.Code
	}

	// Never: the deploy endpoints refuse outright.
	req := httptest.NewRequest("PATCH", "/api/projects/"+id, strings.NewReader(`{"vercelMode":"off"}`))
	req.Header.Set("Cookie", cookieHeader(adminCookie))
	rr := httptest.NewRecorder()
	s.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("update project = %d, body %s", rr.Code, rr.Body.String())
	}
	var updated struct {
		VercelEnabled bool   `json:"vercelEnabled"`
		VercelMode    string `json:"vercelMode"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &updated); err != nil {
		t.Fatal(err)
	}
	if updated.VercelMode != "off" {
		t.Fatal("vercelMode did not persist through the API")
	}
	if updated.VercelEnabled {
		t.Fatal("vercelEnabled must stay false while the selector is off")
	}
	p, err := s.st.GetProject(id)
	if err != nil {
		t.Fatal(err)
	}
	if p.VercelMode != "off" {
		t.Fatal("store did not persist vercel_mode")
	}
	if code := deploy(); code != http.StatusForbidden {
		t.Fatalf("deploy while off = %d, want 403", code)
	}

	// Always: the request now gets past the selector guard and fails later on
	// the missing token instead (a different status).
	req = httptest.NewRequest("PATCH", "/api/projects/"+id, strings.NewReader(`{"vercelMode":"on"}`))
	req.Header.Set("Cookie", cookieHeader(adminCookie))
	rr = httptest.NewRecorder()
	s.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("update project = %d, body %s", rr.Code, rr.Body.String())
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &updated); err != nil {
		t.Fatal(err)
	}
	if !updated.VercelEnabled {
		t.Fatal("vercelEnabled must be effective (true) when the selector is on")
	}
	if code := deploy(); code == http.StatusForbidden {
		t.Fatal("deploy still refused after switching Vercel to always")
	}

	// The next project is unaffected by the previous one.
	create("vercel-opt-in-2")
}
