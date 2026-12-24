package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"v1/internal/mcp"
)

// newFakeMCPAuthServer stands in for a remote MCP server's authorization
// server: metadata, dynamic client registration and a token endpoint.
func newFakeMCPAuthServer(t *testing.T) *httptest.Server {
	return newFakeMCPAuthServerPolicy(t, false)
}

// newLoopbackOnlyMCPAuthServer rejects dynamic client registrations whose
// redirect URI is not loopback, the way Prismic does.
func newLoopbackOnlyMCPAuthServer(t *testing.T) *httptest.Server {
	return newFakeMCPAuthServerPolicy(t, true)
}

func newFakeMCPAuthServerPolicy(t *testing.T, loopbackOnly bool) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	var srv *httptest.Server
	mux.HandleFunc("/.well-known/oauth-protected-resource", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `{"resource":%q,"authorization_servers":[%q],"scopes_supported":["mcp.read"]}`, srv.URL+"/mcp", srv.URL)
	})
	mux.HandleFunc("/.well-known/oauth-authorization-server", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `{"issuer":%q,"authorization_endpoint":%q,"token_endpoint":%q,"registration_endpoint":%q}`,
			srv.URL, srv.URL+"/authorize", srv.URL+"/token", srv.URL+"/register")
	})
	mux.HandleFunc("/register", func(w http.ResponseWriter, r *http.Request) {
		if loopbackOnly {
			var body struct {
				RedirectURIs []string `json:"redirect_uris"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				io.WriteString(w, `{"error":"invalid_client_metadata"}`)
				return
			}
			for _, raw := range body.RedirectURIs {
				u, err := url.Parse(raw)
				if err != nil || !isLoopbackHost(u.Host) {
					w.WriteHeader(http.StatusBadRequest)
					io.WriteString(w, `{"error":"invalid_redirect_uri"}`)
					return
				}
			}
		}
		io.WriteString(w, `{"client_id":"cid-1","client_secret":"secret-1"}`)
	})
	var refreshMu sync.Mutex
	refreshUsed := false
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		switch r.PostForm.Get("grant_type") {
		case "authorization_code":
			if r.PostForm.Get("code") == "" {
				w.WriteHeader(http.StatusBadRequest)
				io.WriteString(w, `{"error":"invalid_grant"}`)
				return
			}
			io.WriteString(w, `{"access_token":"tok-1","refresh_token":"ref-1","expires_in":3600}`)
		case "refresh_token":
			if r.PostForm.Get("refresh_token") != "ref-1" {
				w.WriteHeader(http.StatusBadRequest)
				io.WriteString(w, `{"error":"invalid_grant"}`)
				return
			}
			refreshMu.Lock()
			if refreshUsed {
				refreshMu.Unlock()
				w.WriteHeader(http.StatusBadRequest)
				io.WriteString(w, `{"error":"invalid_grant"}`)
				return
			}
			refreshUsed = true
			refreshMu.Unlock()
			io.WriteString(w, `{"access_token":"tok-2","refresh_token":"ref-2","expires_in":3600}`)
		default:
			w.WriteHeader(http.StatusBadRequest)
			io.WriteString(w, `{"error":"unsupported_grant_type"}`)
		}
	})
	srv = httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func TestMCPOAuthEndToEnd(t *testing.T) {
	as := newFakeMCPAuthServer(t)
	s, adminCookie, _ := newAuthServer(t)

	do := func(method, path, body string) *httptest.ResponseRecorder {
		var r *http.Request
		if body == "" {
			r = httptest.NewRequest(method, path, nil)
		} else {
			r = httptest.NewRequest(method, path, strings.NewReader(body))
		}
		r.Header.Set("Cookie", cookieHeader(adminCookie))
		rr := httptest.NewRecorder()
		s.Handler().ServeHTTP(rr, r)
		return rr
	}

	// Configure a remote server pointing at the fake authorization server.
	rr := do("PUT", "/api/settings", fmt.Sprintf(`{"mcp":[{"id":"r1","name":"Remote","url":%q}]}`, as.URL+"/mcp"))
	if rr.Code != http.StatusOK {
		t.Fatalf("save settings = %d: %s", rr.Code, rr.Body)
	}

	// Start the flow: the response carries the authorization URL.
	rr = do("POST", "/api/mcp/oauth/start", `{"id":"r1"}`)
	if rr.Code != http.StatusOK {
		t.Fatalf("start = %d: %s", rr.Code, rr.Body)
	}
	var start struct {
		URL string `json:"url"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &start); err != nil {
		t.Fatal(err)
	}
	authorize, err := url.Parse(start.URL)
	if err != nil {
		t.Fatal(err)
	}
	if authorize.Path != "/authorize" {
		t.Fatalf("authorize path = %q", authorize.Path)
	}
	q := authorize.Query()
	if q.Get("state") == "" {
		t.Fatal("the authorization URL must carry a state")
	}
	if q.Get("code_challenge_method") != "S256" || q.Get("code_challenge") == "" {
		t.Fatal("the authorization URL must carry a PKCE challenge")
	}
	if q.Get("client_id") != "cid-1" {
		t.Fatalf("client_id = %q, want the registered client", q.Get("client_id"))
	}
	if !strings.Contains(q.Get("redirect_uri"), "/api/auth/mcp/oauth/callback") {
		t.Fatalf("redirect_uri = %q, want the public auth callback", q.Get("redirect_uri"))
	}

	// Before authorizing, the status says there is no grant.
	rr = do("GET", "/api/mcp/status", "")
	var status struct {
		OAuth map[string]string `json:"oauth"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &status); err != nil {
		t.Fatal(err)
	}
	if status.OAuth["r1"] != "none" {
		t.Fatalf("oauth status before connecting = %v", status.OAuth)
	}

	// The authorization server redirects the browser back. No v1 session
	// cookie is present here: the auth middleware must let the callback through.
	req := httptest.NewRequest("GET", "/api/auth/mcp/oauth/callback?code=the-code&state="+url.QueryEscape(q.Get("state")), nil)
	rr = httptest.NewRecorder()
	s.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusFound {
		t.Fatalf("callback = %d: %s", rr.Code, rr.Body)
	}
	if loc := rr.Header().Get("Location"); !strings.Contains(loc, "mcp=connected") {
		t.Fatalf("callback redirect = %q, want a connected result", loc)
	}

	rr = do("GET", "/api/mcp/status", "")
	if err := json.Unmarshal(rr.Body.Bytes(), &status); err != nil {
		t.Fatal(err)
	}
	if status.OAuth["r1"] != "connected" {
		t.Fatalf("oauth status after connecting = %v", status.OAuth)
	}

	// Disconnecting forgets the grant.
	if rr = do("POST", "/api/mcp/oauth/disconnect", `{"id":"r1"}`); rr.Code != http.StatusNoContent {
		t.Fatalf("disconnect = %d: %s", rr.Code, rr.Body)
	}
	rr = do("GET", "/api/mcp/status", "")
	if err := json.Unmarshal(rr.Body.Bytes(), &status); err != nil {
		t.Fatal(err)
	}
	if status.OAuth["r1"] != "none" {
		t.Fatalf("oauth status after disconnecting = %v", status.OAuth)
	}
}

func TestMCPOAuthCallbackRejectsUnknownState(t *testing.T) {
	s, _, _ := newAuthServer(t)
	req := httptest.NewRequest("GET", "/api/auth/mcp/oauth/callback?code=x&state=never-issued", nil)
	rr := httptest.NewRecorder()
	s.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusFound {
		t.Fatalf("callback = %d, want a redirect back to settings", rr.Code)
	}
	if loc := rr.Header().Get("Location"); !strings.Contains(loc, "mcp=error") {
		t.Fatalf("redirect = %q, want an error result", loc)
	}
}

func TestMCPOAuthLoopbackFallbackAndManualComplete(t *testing.T) {
	as := newLoopbackOnlyMCPAuthServer(t)
	s, adminCookie, _ := newAuthServer(t)

	do := func(method, path, body string) *httptest.ResponseRecorder {
		var r *http.Request
		if body == "" {
			r = httptest.NewRequest(method, path, nil)
		} else {
			r = httptest.NewRequest(method, path, strings.NewReader(body))
		}
		r.Header.Set("Cookie", cookieHeader(adminCookie))
		rr := httptest.NewRecorder()
		s.Handler().ServeHTTP(rr, r)
		return rr
	}

	rr := do("PUT", "/api/settings", fmt.Sprintf(`{"mcp":[{"id":"r1","name":"Remote","url":%q}]}`, as.URL+"/mcp"))
	if rr.Code != http.StatusOK {
		t.Fatalf("save settings = %d: %s", rr.Code, rr.Body)
	}

	// Start from a public origin; DCR rejects it, so v1 registers loopback
	// and tells the UI to use the manual paste-back flow.
	req := httptest.NewRequest("POST", "/api/mcp/oauth/start", strings.NewReader(`{"id":"r1"}`))
	req.Host = "v1.example.com"
	req.Header.Set("X-Forwarded-Proto", "https")
	req.Header.Set("Cookie", cookieHeader(adminCookie))
	rr = httptest.NewRecorder()
	s.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("start = %d: %s", rr.Code, rr.Body)
	}
	var start struct {
		URL         string `json:"url"`
		RedirectURI string `json:"redirectUri"`
		Manual      bool   `json:"manual"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &start); err != nil {
		t.Fatal(err)
	}
	if !start.Manual {
		t.Fatalf("manual = false, want true for loopback fallback; body=%s", rr.Body)
	}
	if !strings.HasPrefix(start.RedirectURI, "http://127.0.0.1:") || !strings.Contains(start.RedirectURI, "/api/auth/mcp/oauth/callback") {
		t.Fatalf("redirectUri = %q, want a loopback auth callback", start.RedirectURI)
	}
	authorize, err := url.Parse(start.URL)
	if err != nil {
		t.Fatal(err)
	}
	q := authorize.Query()
	if q.Get("redirect_uri") != start.RedirectURI {
		t.Fatalf("authorize redirect_uri = %q, want %q", q.Get("redirect_uri"), start.RedirectURI)
	}

	// The browser lands on loopback with code+state; the UI posts that URL back.
	callback := start.RedirectURI + "?code=the-code&state=" + url.QueryEscape(q.Get("state"))
	rr = do("POST", "/api/mcp/oauth/complete", fmt.Sprintf(`{"id":"r1","url":%q}`, callback))
	if rr.Code != http.StatusOK {
		t.Fatalf("complete = %d: %s", rr.Code, rr.Body)
	}

	rr = do("GET", "/api/mcp/status", "")
	var status struct {
		OAuth map[string]string `json:"oauth"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &status); err != nil {
		t.Fatal(err)
	}
	if status.OAuth["r1"] != "connected" {
		t.Fatalf("oauth status after manual complete = %v", status.OAuth)
	}
}

func TestMCPOAuthStartRejectsNonRemoteServer(t *testing.T) {
	s, adminCookie, _ := newAuthServer(t)
	req := httptest.NewRequest("PUT", "/api/settings", strings.NewReader(`{"mcp":[{"id":"c1","name":"Local","command":"npx","args":["-y","server"]}]}`))
	req.Header.Set("Cookie", cookieHeader(adminCookie))
	rr := httptest.NewRecorder()
	s.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("save = %d: %s", rr.Code, rr.Body)
	}

	req = httptest.NewRequest("POST", "/api/mcp/oauth/start", strings.NewReader(`{"id":"c1"}`))
	req.Header.Set("Cookie", cookieHeader(adminCookie))
	rr = httptest.NewRecorder()
	s.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("start for a stdio server = %d, want 400: %s", rr.Code, rr.Body)
	}
}

func TestMCPOAuthStartReportsDiscoveryFailure(t *testing.T) {
	// A server that publishes no metadata must produce a readable error rather
	// than an empty authorization URL.
	dead := httptest.NewServer(http.NotFoundHandler())
	defer dead.Close()

	s, adminCookie, _ := newAuthServer(t)
	req := httptest.NewRequest("PUT", "/api/settings", strings.NewReader(fmt.Sprintf(`{"mcp":[{"id":"r1","name":"Remote","url":%q}]}`, dead.URL+"/mcp")))
	req.Header.Set("Cookie", cookieHeader(adminCookie))
	rr := httptest.NewRecorder()
	s.Handler().ServeHTTP(rr, req)

	req = httptest.NewRequest("POST", "/api/mcp/oauth/start", strings.NewReader(`{"id":"r1"}`))
	req.Header.Set("Cookie", cookieHeader(adminCookie))
	rr = httptest.NewRecorder()
	s.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("start = %d, want 502: %s", rr.Code, rr.Body)
	}
	if !strings.Contains(rr.Body.String(), "OAuth metadata") {
		t.Fatalf("error = %s, want it to mention the missing metadata", rr.Body)
	}
}

func TestMCPOAuthFlowSurvivesServerRestart(t *testing.T) {
	as := newFakeMCPAuthServer(t)
	s1, adminCookie, _ := newAuthServer(t)
	do := func(s *Server, method, path, body string) *httptest.ResponseRecorder {
		var r *http.Request
		if body == "" {
			r = httptest.NewRequest(method, path, nil)
		} else {
			r = httptest.NewRequest(method, path, strings.NewReader(body))
		}
		r.Header.Set("Cookie", cookieHeader(adminCookie))
		rr := httptest.NewRecorder()
		s.Handler().ServeHTTP(rr, r)
		return rr
	}
	if rr := do(s1, "PUT", "/api/settings", fmt.Sprintf(`{"mcp":[{"id":"r1","name":"Remote","url":%q}]}`, as.URL+"/mcp")); rr.Code != http.StatusOK {
		t.Fatalf("save settings = %d: %s", rr.Code, rr.Body)
	}
	rr := do(s1, "POST", "/api/mcp/oauth/start", `{"id":"r1"}`)
	if rr.Code != http.StatusOK {
		t.Fatalf("start = %d: %s", rr.Code, rr.Body)
	}
	var start struct {
		URL string `json:"url"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &start); err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(start.URL)
	if err != nil {
		t.Fatal(err)
	}
	state := u.Query().Get("state")

	// An update/restart replaces the Server over the same store while the user
	// is still at the authorization server.
	s2 := New(s1.cfg, s1.st)
	req := httptest.NewRequest("GET", "/api/auth/mcp/oauth/callback?code=the-code&state="+url.QueryEscape(state), nil)
	rr = httptest.NewRecorder()
	s2.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusFound || !strings.Contains(rr.Header().Get("Location"), "mcp=connected") {
		t.Fatalf("callback after restart = %d %q", rr.Code, rr.Header().Get("Location"))
	}
	rr = do(s2, "GET", "/api/mcp/status", "")
	var status struct {
		OAuth map[string]string `json:"oauth"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &status); err != nil {
		t.Fatal(err)
	}
	if status.OAuth["r1"] != "connected" {
		t.Fatalf("oauth status after restart callback = %v", status.OAuth)
	}
}

func TestMCPOAuthStartKeepsExistingGrant(t *testing.T) {
	as := newLoopbackOnlyMCPAuthServer(t)
	s, adminCookie, _ := newAuthServer(t)
	do := func(method, path, body string) *httptest.ResponseRecorder {
		var r *http.Request
		if body == "" {
			r = httptest.NewRequest(method, path, nil)
		} else {
			r = httptest.NewRequest(method, path, strings.NewReader(body))
		}
		r.Header.Set("Cookie", cookieHeader(adminCookie))
		rr := httptest.NewRecorder()
		s.Handler().ServeHTTP(rr, r)
		return rr
	}
	if rr := do("PUT", "/api/settings", fmt.Sprintf(`{"mcp":[{"id":"r1","name":"Remote","url":%q}]}`, as.URL+"/mcp")); rr.Code != http.StatusOK {
		t.Fatalf("save settings = %d: %s", rr.Code, rr.Body)
	}
	// Start + complete the manual loopback flow from a public origin.
	req := httptest.NewRequest("POST", "/api/mcp/oauth/start", strings.NewReader(`{"id":"r1"}`))
	req.Host = "v1.example.com"
	req.Header.Set("X-Forwarded-Proto", "https")
	req.Header.Set("Cookie", cookieHeader(adminCookie))
	rr := httptest.NewRecorder()
	s.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("start = %d: %s", rr.Code, rr.Body)
	}
	var start struct {
		URL         string `json:"url"`
		RedirectURI string `json:"redirectUri"`
		Manual      bool   `json:"manual"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &start); err != nil {
		t.Fatal(err)
	}
	u, _ := url.Parse(start.URL)
	callback := start.RedirectURI + "?code=the-code&state=" + url.QueryEscape(u.Query().Get("state"))
	if rr = do("POST", "/api/mcp/oauth/complete", fmt.Sprintf(`{"id":"r1","url":%q}`, callback)); rr.Code != http.StatusOK {
		t.Fatalf("complete = %d: %s", rr.Code, rr.Body)
	}
	before, ok := (&oauthStore{s: s}).load("r1")
	if !ok || before.AccessToken != "tok-1" || before.RefreshToken != "ref-1" {
		t.Fatalf("grant after auth = %+v", before)
	}

	// Starting again from the public origin has a different redirect URI, which
	// registers a fresh client — but must not wipe the working grant.
	req = httptest.NewRequest("POST", "/api/mcp/oauth/start", strings.NewReader(`{"id":"r1"}`))
	req.Host = "v1.example.com"
	req.Header.Set("X-Forwarded-Proto", "https")
	req.Header.Set("Cookie", cookieHeader(adminCookie))
	rr = httptest.NewRecorder()
	s.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("second start = %d: %s", rr.Code, rr.Body)
	}
	after, ok := (&oauthStore{s: s}).load("r1")
	if !ok || after.AccessToken != before.AccessToken || after.RefreshToken != before.RefreshToken {
		t.Fatalf("starting a new flow wiped the existing grant: %+v -> %+v", before, after)
	}
}

func TestMCPOAuthRefreshAfterRestartIsSerialized(t *testing.T) {
	as := newFakeMCPAuthServer(t)
	s1, adminCookie, _ := newAuthServer(t)
	req := httptest.NewRequest("PUT", "/api/settings", strings.NewReader(fmt.Sprintf(`{"mcp":[{"id":"r1","name":"Remote","url":%q}]}`, as.URL+"/mcp")))
	req.Header.Set("Cookie", cookieHeader(adminCookie))
	rr := httptest.NewRecorder()
	s1.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("save = %d: %s", rr.Code, rr.Body)
	}
	if err := (&oauthStore{s: s1}).save("r1", mcp.OAuthTokens{
		ClientID:     "cid-1",
		ClientSecret: "secret-1",
		RedirectURI:  "https://v1.example.com/api/auth/mcp/oauth/callback",
		AccessToken:  "expired",
		RefreshToken: "ref-1",
		TokenURL:     as.URL + "/token",
		Resource:     as.URL + "/mcp",
		Expiry:       time.Now().Add(-time.Hour),
	}); err != nil {
		t.Fatal(err)
	}

	// Restart over the same store; the refreshable grant must survive.
	s2 := New(s1.cfg, s1.st)
	store := &oauthStore{s: s2}
	if got := s2.mcpOAuthStatus()["r1"]; got != "refreshable" {
		t.Fatalf("status after restart = %q, want refreshable", got)
	}

	// Concurrent calls must share one refresh so a rotating refresh token is
	// not consumed twice.
	const n = 5
	var wg sync.WaitGroup
	errs := make(chan error, n)
	toks := make(chan string, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			tok, err := store.AccessToken(context.Background(), "r1")
			if err != nil {
				errs <- err
				return
			}
			toks <- tok
		}()
	}
	wg.Wait()
	close(errs)
	close(toks)
	for err := range errs {
		t.Fatalf("refresh failed: %v", err)
	}
	for tok := range toks {
		if tok != "tok-2" {
			t.Fatalf("access token = %q, want refreshed tok-2", tok)
		}
	}
	final, ok := store.load("r1")
	if !ok || final.AccessToken != "tok-2" || final.RefreshToken != "ref-2" {
		t.Fatalf("refreshed grant = %+v", final)
	}
	if final.ClientID != "cid-1" || final.ClientSecret != "secret-1" || final.RedirectURI == "" {
		t.Fatalf("refresh lost client details: %+v", final)
	}
	if got := s2.mcpOAuthStatus()["r1"]; got != "connected" {
		t.Fatalf("status after refresh = %q, want connected", got)
	}
}
