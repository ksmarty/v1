package server

// OAuth for remote MCP servers. A remote server that answers 401 is unusable
// without a token, so v1 runs the authorization-code flow with PKCE against the
// server's published metadata, stores the grant, and refreshes it silently.

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"v1/internal/mcp"
	"v1/internal/store"
)

// mcpOAuthKey is the settings key holding one server's grant.
func mcpOAuthKey(serverID string) string { return "mcp_oauth_" + serverID }

// mcpOAuthFlowsKey holds in-flight authorization attempts so a callback still
// completes after v1 restarts or is updated while the browser is at the AS.
const mcpOAuthFlowsKey = "mcp_oauth_flows"

// oauthStore persists grants and implements mcp.TokenSource.
type oauthStore struct{ s *Server }

func (o *oauthStore) load(serverID string) (mcp.OAuthTokens, bool) {
	v, ok, err := o.s.st.GetSetting(mcpOAuthKey(serverID))
	if err != nil || !ok || strings.TrimSpace(v) == "" {
		return mcp.OAuthTokens{}, false
	}
	var t mcp.OAuthTokens
	if err := json.Unmarshal([]byte(v), &t); err != nil {
		return mcp.OAuthTokens{}, false
	}
	return t, true
}

// saveLocked writes a grant; callers hold mcpTokenMu.
func (o *oauthStore) saveLocked(serverID string, t mcp.OAuthTokens) error {
	raw, err := json.Marshal(t)
	if err != nil {
		return err
	}
	return o.s.st.SetSetting(mcpOAuthKey(serverID), string(raw))
}

func (o *oauthStore) save(serverID string, t mcp.OAuthTokens) error {
	o.s.mcpTokenMu.Lock()
	defer o.s.mcpTokenMu.Unlock()
	return o.saveLocked(serverID, t)
}

// AccessToken returns a bearer token, refreshing an expired grant. No grant
// means an empty token: the request goes out unauthenticated and the resulting
// 401 is what tells the user to connect.
func (o *oauthStore) AccessToken(ctx context.Context, serverID string) (string, error) {
	o.s.mcpTokenMu.Lock()
	defer o.s.mcpTokenMu.Unlock()
	t, ok := o.load(serverID)
	if !ok {
		return "", nil
	}
	if t.Valid(time.Now()) {
		return t.AccessToken, nil
	}
	if !t.CanRefresh() {
		return "", nil
	}
	refreshed, err := mcp.RefreshAccessToken(ctx, nil, t)
	if err != nil {
		return "", err
	}
	if err := o.saveLocked(serverID, *refreshed); err != nil {
		return "", err
	}
	return refreshed.AccessToken, nil
}

// Invalidate expires the stored token so the next call refreshes it, keeping
// the refresh token and the client registration.
func (o *oauthStore) Invalidate(serverID string) {
	o.s.mcpTokenMu.Lock()
	defer o.s.mcpTokenMu.Unlock()
	t, ok := o.load(serverID)
	if !ok {
		return
	}
	t.Expiry = time.Now().Add(-time.Hour)
	_ = o.saveLocked(serverID, t)
}

// mcpOAuthFlow is one authorization attempt awaiting its redirect back.
type mcpOAuthFlow struct {
	ServerID     string          `json:"serverId"`
	Verifier     string          `json:"verifier"`
	ClientID     string          `json:"clientId"`
	ClientSecret string          `json:"clientSecret"`
	RedirectURI  string          `json:"redirectUri"`
	Cfg          mcp.OAuthConfig `json:"cfg"`
	CreatedAt    time.Time       `json:"createdAt"`
}

// oauthFlowTTL bounds how long a started flow stays valid.
const oauthFlowTTL = 15 * time.Minute

// pendingOAuth holds in-flight flows, keyed by their state parameter, persisted
// in settings so restarts/updates do not invalidate an authorization link.
type pendingOAuth struct {
	mu sync.Mutex
	st *store.Store
}

func newPendingOAuth(st *store.Store) *pendingOAuth {
	return &pendingOAuth{st: st}
}

func (p *pendingOAuth) load() map[string]mcpOAuthFlow {
	flows := map[string]mcpOAuthFlow{}
	raw, ok, err := p.st.GetSetting(mcpOAuthFlowsKey)
	if err != nil || !ok || strings.TrimSpace(raw) == "" {
		return flows
	}
	_ = json.Unmarshal([]byte(raw), &flows)
	if flows == nil {
		flows = map[string]mcpOAuthFlow{}
	}
	return flows
}

func (p *pendingOAuth) save(flows map[string]mcpOAuthFlow) error {
	if len(flows) == 0 {
		return p.st.DeleteSetting(mcpOAuthFlowsKey)
	}
	raw, err := json.Marshal(flows)
	if err != nil {
		return err
	}
	return p.st.SetSetting(mcpOAuthFlowsKey, string(raw))
}

func pruneOAuthFlows(flows map[string]mcpOAuthFlow) {
	for k, v := range flows {
		if time.Since(v.CreatedAt) > oauthFlowTTL {
			delete(flows, k)
		}
	}
}

func (p *pendingOAuth) put(state string, f mcpOAuthFlow) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	flows := p.load()
	pruneOAuthFlows(flows)
	flows[state] = f
	return p.save(flows)
}

func (p *pendingOAuth) take(state string) (mcpOAuthFlow, bool) {
	if state == "" {
		return mcpOAuthFlow{}, false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	flows := p.load()
	before := len(flows)
	pruneOAuthFlows(flows)
	f, ok := flows[state]
	if ok {
		delete(flows, state) // single use
	}
	if ok || len(flows) != before {
		_ = p.save(flows)
	}
	return f, ok && time.Since(f.CreatedAt) <= oauthFlowTTL
}

// oauthRedirectURI is where the authorization server sends the browser back.
// It must match the URI registered with the client, so it is derived from the
// request, honouring a reverse proxy's forwarded headers. The callback lives
// under /api/auth/ so it is exempt from the auth middleware: the authorization
// server redirects the browser there without a v1 session, and the single-use
// state + PKCE verifier are what prove the callback belongs to this flow.
func requestHost(r *http.Request) string {
	host := r.Host
	if h := strings.TrimSpace(r.Header.Get("X-Forwarded-Host")); h != "" {
		host = strings.TrimSpace(strings.Split(h, ",")[0])
	}
	return strings.TrimSpace(host)
}

func (s *Server) oauthRedirectURI(r *http.Request) string {
	if s.cfg.MCPRedirectURI != "" {
		return s.cfg.MCPRedirectURI
	}
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	if p := strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")); p != "" {
		scheme = strings.TrimSpace(strings.Split(p, ",")[0])
	}
	return scheme + "://" + requestHost(r) + "/api/auth/mcp/oauth/callback"
}

// loopbackRedirectURI is the fallback for authorization servers (Prismic, for
// example) whose dynamic client registration only allows loopback callbacks.
func (s *Server) loopbackRedirectURI() string {
	return "http://127.0.0.1:" + strconv.Itoa(s.cfg.Port) + "/api/auth/mcp/oauth/callback"
}

func isLoopbackHost(host string) bool {
	h := strings.TrimSpace(host)
	if hh, _, err := net.SplitHostPort(h); err == nil {
		h = hh
	}
	h = strings.ToLower(strings.Trim(h, "[]"))
	return h == "localhost" || h == "127.0.0.1" || h == "::1"
}

func isLoopbackRedirect(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && isLoopbackHost(u.Host)
}

func (s *Server) registerMCPClient(ctx context.Context, cfg *mcp.OAuthConfig, redirectURI string) (string, string, string, error) {
	if cfg.RegistrationEndpoint == "" {
		return "", "", "", errors.New("this server does not support automatic client registration; configure a client id manually")
	}
	clientID, secret, err := mcp.RegisterClient(ctx, nil, cfg, redirectURI, "v1")
	if err != nil && !isLoopbackRedirect(redirectURI) {
		loop := s.loopbackRedirectURI()
		if loop != redirectURI {
			if id2, secret2, err2 := mcp.RegisterClient(ctx, nil, cfg, loop, "v1"); err2 == nil {
				return id2, secret2, loop, nil
			}
		}
	}
	if err != nil {
		return "", "", "", err
	}
	return clientID, secret, redirectURI, nil
}

// mcpRemoteServer finds a configured remote server by id.
func (s *Server) mcpRemoteServer(id string) (mcp.ServerConfig, bool) {
	for _, cfg := range s.mcpServers() {
		if cfg.ID == id {
			return cfg, strings.TrimSpace(cfg.URL) != ""
		}
	}
	return mcp.ServerConfig{}, false
}

// handleMCPOAuthStart discovers the server's authorization endpoints, registers
// a client if needed, and returns the URL to send the browser to.
func (s *Server) handleMCPOAuthStart(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	cfg, ok := s.mcpRemoteServer(body.ID)
	if !ok {
		writeError(w, http.StatusBadRequest, "that server has no url to authorize against")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()

	discovered, err := mcp.DiscoverOAuth(ctx, nil, cfg.URL)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}

	store := &oauthStore{s: s}
	tokens, _ := store.load(body.ID)
	redirectURI := s.oauthRedirectURI(r)
	// Reuse the stored client registration only when it matches this redirect
	// URI. Otherwise register a client for this attempt, but keep any existing
	// grant intact until the new authorization actually succeeds — wiping it
	// here would destroy a still-refreshable token just because the flow was
	// started again (or the redirect origin changed).
	if tokens.ClientID == "" || tokens.RedirectURI != redirectURI {
		clientID, secret, usedURI, err := s.registerMCPClient(ctx, discovered, redirectURI)
		if err != nil {
			writeError(w, http.StatusBadGateway, err.Error())
			return
		}
		tokens = mcp.OAuthTokens{ClientID: clientID, ClientSecret: secret, RedirectURI: usedURI}
		redirectURI = usedURI
	}
	manual := isLoopbackRedirect(redirectURI) && !isLoopbackHost(requestHost(r))

	pkce, err := mcp.NewPKCE()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not generate the PKCE challenge")
		return
	}
	state, err := mcp.RandomToken(24)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not generate a state parameter")
		return
	}
	if err := s.mcpOAuthFlows.put(state, mcpOAuthFlow{
		ServerID:     body.ID,
		Verifier:     pkce.Verifier,
		ClientID:     tokens.ClientID,
		ClientSecret: tokens.ClientSecret,
		RedirectURI:  redirectURI,
		Cfg:          *discovered,
		CreatedAt:    time.Now(),
	}); err != nil {
		writeError(w, http.StatusInternalServerError, "could not store the authorization flow")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"url":         mcp.AuthorizeURL(discovered, tokens.ClientID, redirectURI, state, pkce.Challenge),
		"redirectUri": redirectURI,
		"manual":      manual,
	})
}

// completeMCPOAuth exchanges the authorization code in q and stores the grant.
// It is shared by the browser callback and the manual paste-back endpoint used
// when the server's callback points at loopback instead of this v1 origin.
func (s *Server) completeMCPOAuth(ctx context.Context, q url.Values, expectedID string) (string, error) {
	if e := q.Get("error"); e != "" {
		msg := e
		if d := strings.TrimSpace(q.Get("error_description")); d != "" {
			msg += ": " + d
		}
		return "", errors.New(msg)
	}
	if q.Get("code") == "" {
		return "", errors.New("the callback URL has no authorization code")
	}
	flow, ok := s.mcpOAuthFlows.take(q.Get("state"))
	if !ok {
		return "", errors.New("this authorization link is no longer valid — start again")
	}
	if expectedID != "" && flow.ServerID != expectedID {
		return "", errors.New("this authorization link belongs to a different server")
	}
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	tokens, err := mcp.ExchangeCode(ctx, nil, &flow.Cfg, q.Get("code"), flow.Verifier, flow.ClientID, flow.ClientSecret, flow.RedirectURI)
	if err != nil {
		return "", err
	}
	if err := (&oauthStore{s: s}).save(flow.ServerID, *tokens); err != nil {
		return "", errors.New("the server authorized but v1 could not store the token")
	}
	return flow.ServerID, nil
}

// handleMCPOAuthCallback exchanges the authorization code and stores the grant,
// then returns the browser to the settings page.
func (s *Server) handleMCPOAuthCallback(w http.ResponseWriter, r *http.Request) {
	back := func(status, reason string) {
		target := "/settings?mcp=" + status
		if reason != "" {
			target += "&reason=" + url.QueryEscape(reason)
		}
		http.Redirect(w, r, target, http.StatusFound)
	}
	q := r.URL.Query()
	if _, err := s.completeMCPOAuth(r.Context(), q, ""); err != nil {
		back("error", err.Error())
		return
	}
	back("connected", "")
}

// handleMCPOAuthComplete accepts a pasted-back callback URL and finishes the
// flow. It is the fallback when an authorization server only permits a
// loopback redirect URI and v1 is accessed from another machine over the web.
func (s *Server) handleMCPOAuthComplete(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID    string `json:"id"`
		URL   string `json:"url"`
		Code  string `json:"code"`
		State string `json:"state"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	var q url.Values
	if raw := strings.TrimSpace(body.URL); raw != "" {
		u, err := url.Parse(raw)
		if err != nil {
			writeError(w, http.StatusBadRequest, "that is not a valid callback URL")
			return
		}
		q = u.Query()
		if len(q) == 0 {
			q, err = url.ParseQuery(raw)
			if err != nil {
				writeError(w, http.StatusBadRequest, "that is not a valid callback URL")
				return
			}
		}
	} else if body.Code != "" {
		q = url.Values{"code": {body.Code}, "state": {body.State}}
	} else {
		writeError(w, http.StatusBadRequest, "url is required")
		return
	}
	if _, err := s.completeMCPOAuth(r.Context(), q, body.ID); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleMCPOAuthDisconnect forgets a server's grant.
func (s *Server) handleMCPOAuthDisconnect(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if body.ID == "" {
		writeError(w, http.StatusBadRequest, "id is required")
		return
	}
	s.mcpTokenMu.Lock()
	err := s.st.DeleteSetting(mcpOAuthKey(body.ID))
	s.mcpTokenMu.Unlock()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not clear the stored token")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// mcpOAuthStatus reports, per server id, whether a usable grant exists. It is
// merged into the MCP status response so the UI can label the button.
func (s *Server) mcpOAuthStatus() map[string]string {
	out := map[string]string{}
	store := &oauthStore{s: s}
	for _, cfg := range s.mcpServers() {
		if strings.TrimSpace(cfg.URL) == "" {
			continue
		}
		t, ok := store.load(cfg.ID)
		switch {
		case !ok || t.AccessToken == "":
			// No grant yet. A stored client registration alone is not a
			// connection.
			out[cfg.ID] = "none"
		case t.Valid(time.Now()):
			out[cfg.ID] = "connected"
		case t.CanRefresh():
			out[cfg.ID] = "refreshable"
		default:
			out[cfg.ID] = "expired"
		}
	}
	return out
}
