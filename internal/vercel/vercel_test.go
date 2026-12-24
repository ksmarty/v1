package vercel

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestListDeploymentsUsesListEndpointAndProjectFilter(t *testing.T) {
	var gotPath, projectID, limit string
	c := &Client{
		Token: "tok",
		HTTP: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			gotPath = r.URL.Path
			projectID = r.URL.Query().Get("projectId")
			limit = r.URL.Query().Get("limit")
			body := `{"deployments":[{"uid":"dpl_1","url":"growandflourish2-svelte.vercel.app","readyState":"READY","created":1700000000,"target":"production"}]}`
			return &http.Response{
				StatusCode: http.StatusOK,
				Body:       io.NopCloser(strings.NewReader(body)),
				Header:     make(http.Header),
				Request:    r,
			}, nil
		})},
	}

	deps, err := c.ListDeployments(context.Background(), "growandflourish2-svelte", 5)
	if err != nil {
		t.Fatalf("ListDeployments: %v", err)
	}
	if gotPath != "/v7/deployments" {
		t.Fatalf("path = %q, want /v7/deployments", gotPath)
	}
	if projectID != "growandflourish2-svelte" {
		t.Fatalf("projectId = %q, want growandflourish2-svelte", projectID)
	}
	if limit != "5" {
		t.Fatalf("limit = %q, want 5", limit)
	}
	if len(deps) != 1 || deps[0].ID != "dpl_1" || deps[0].State != "READY" || !deps[0].Production {
		t.Fatalf("unexpected deployments: %+v", deps)
	}
}
