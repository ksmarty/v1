package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"v1/internal/config"
	"v1/internal/store"
)

func TestWaitHarnessReportsStartupFailure(t *testing.T) {
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	s := New(config.Config{DataDir: t.TempDir(), HarnessMode: config.HarnessPi}, st)

	got := make(chan error, 1)
	go func() {
		_, err := s.waitHarness(context.Background())
		got <- err
	}()
	select {
	case err := <-got:
		t.Fatalf("waitHarness returned before startup resolved: %v", err)
	case <-time.After(20 * time.Millisecond):
	}

	s.SetHarnessError(errors.New("sidecar exploded"))
	select {
	case err := <-got:
		if err == nil || !strings.Contains(err.Error(), "sidecar exploded") || !strings.Contains(err.Error(), "make sidecar-deps") {
			t.Fatalf("waitHarness error = %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("waitHarness did not unblock after SetHarnessError")
	}

	rr := httptest.NewRecorder()
	s.Handler().ServeHTTP(rr, httptest.NewRequest("GET", "/api/healthz", nil))
	var health map[string]any
	if err := json.Unmarshal(rr.Body.Bytes(), &health); err != nil {
		t.Fatal(err)
	}
	if health["harness"] != "error" {
		t.Fatalf("health harness = %v, want error", health["harness"])
	}
	if !strings.Contains(health["harnessError"].(string), "sidecar exploded") {
		t.Fatalf("health harnessError = %v", health["harnessError"])
	}
}

func TestHealthzHarnessGoMode(t *testing.T) {
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	s := New(config.Config{DataDir: t.TempDir()}, st)
	rr := httptest.NewRecorder()
	s.Handler().ServeHTTP(rr, httptest.NewRequest("GET", "/api/healthz", nil))
	var health map[string]any
	if err := json.Unmarshal(rr.Body.Bytes(), &health); err != nil {
		t.Fatal(err)
	}
	if health["harness"] != "go" {
		t.Fatalf("health harness = %v, want go", health["harness"])
	}
}
