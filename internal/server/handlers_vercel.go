package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"v1/internal/agent"
	"v1/internal/auth"
	"v1/internal/store"
	"v1/internal/vercel"
)

// Vercel OAuth authorization-code flow. Flow state lives in memory only,
// keyed by the random state value (same pattern as the OIDC flow).

type vercelFlow struct {
	userID    string // the v1 user who started the flow; the callback must match
	expiresAt time.Time
}

const vercelFlowTTL = 10 * time.Minute

// vercelRedirectURI resolves the OAuth callback URI: the configured
// V1_VERCEL_REDIRECT_URI wins, otherwise it is derived from the request
// (X-Forwarded-Proto when present, else the TLS state).
func (s *Server) vercelRedirectURI(r *http.Request) string {
	if s.cfg.VercelRedirectURI != "" {
		return s.cfg.VercelRedirectURI
	}
	scheme := "http"
	if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		scheme = "https"
	}
	return scheme + "://" + r.Host + "/api/auth/vercel/oauth/callback"
}

func (s *Server) pruneVercelFlows() {
	now := time.Now()
	s.vercelMu.Lock()
	for state, f := range s.vercelFlows {
		if now.After(f.expiresAt) {
			delete(s.vercelFlows, state)
		}
	}
	s.vercelMu.Unlock()
}

// handleVercelOAuthStart begins the flow: stores a random state and redirects
// the browser to Vercel's authorization endpoint. Both the start and callback
// live under /api/auth/ so they are exempt from the auth middleware.
func (s *Server) handleVercelOAuthStart(w http.ResponseWriter, r *http.Request) {
	clientID, clientSecret := s.vercelOAuthClientID(), s.vercelOAuthClientSecret()
	if clientID == "" || clientSecret == "" {
		writeError(w, http.StatusBadRequest, "Vercel OAuth client id and secret are not configured (add them in Settings)")
		return
	}
	state, err := auth.RandomHex(32)
	if err != nil {
		log.Printf("vercel: generating state: %v", err)
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.pruneVercelFlows()
	// Bind the flow to the logged-in user: the callback must arrive in the
	// same session, so a flow started in one browser can't be completed by
	// another account (which would store the token under the wrong user).
	u, ok := s.auth.User(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "not authenticated")
		return
	}
	s.vercelMu.Lock()
	s.vercelFlows[state] = &vercelFlow{userID: u.ID, expiresAt: time.Now().Add(vercelFlowTTL)}
	s.vercelMu.Unlock()
	http.Redirect(w, r, vercel.AuthorizeURL(clientID, s.vercelRedirectURI(r), state), http.StatusFound)
}

// handleVercelOAuthCallback exchanges the authorization code for a token and
// stores it. Failures redirect to /settings with a marker instead of showing
// an error page.
func (s *Server) handleVercelOAuthCallback(w http.ResponseWriter, r *http.Request) {
	fail := func(why string) {
		http.Redirect(w, r, "/settings?page=vercel&vercel="+url.QueryEscape(why), http.StatusFound)
	}
	q := r.URL.Query()
	if q.Get("error") != "" || q.Get("state") == "" || q.Get("code") == "" {
		fail("error")
		return
	}
	state := q.Get("state")
	s.vercelMu.Lock()
	flow, ok := s.vercelFlows[state]
	if ok && time.Now().After(flow.expiresAt) {
		delete(s.vercelFlows, state)
		ok = false
	}
	// Verify the *session* before consuming the flow: the token must land on
	// the account that started the flow, not whoever happens to complete it.
	u, authed := s.auth.User(r)
	if !authed {
		s.vercelMu.Unlock()
		log.Printf("vercel: OAuth callback without a session")
		fail("session_mismatch")
		return
	}
	if !ok || u.ID != flow.userID {
		if ok {
			delete(s.vercelFlows, state)
		}
		s.vercelMu.Unlock()
		fail("session_mismatch")
		return
	}
	if ok {
		delete(s.vercelFlows, state)
	}
	s.vercelMu.Unlock()
	if !ok {
		fail("expired")
		return
	}

	clientID, clientSecret := s.vercelOAuthClientID(), s.vercelOAuthClientSecret()
	tok, err := vercel.ExchangeCode(r.Context(), clientID, clientSecret, q.Get("code"), s.vercelRedirectURI(r))
	if err != nil {
		log.Printf("vercel: exchanging code: %v", err)
		// Vercel reports a bad client id/secret as invalid_client — tell the
		// user what to check instead of a silent error.
		reason := "error"
		if strings.Contains(strings.ToLower(err.Error()), "invalid_client") {
			reason = "invalid_client"
		}
		fail(reason)
		return
	}
	u, ok = s.auth.User(r)
	if !ok {
		log.Printf("vercel: no session for OAuth callback")
		fail("error")
		return
	}
	if err := s.st.SetUserSetting(u.ID, keyVercelToken, tok.AccessToken); err != nil {
		log.Printf("vercel: storing token: %v", err)
		fail("error")
		return
	}
	if tok.RefreshToken != "" {
		if err := s.st.SetUserSetting(u.ID, keyVercelRefreshToken, tok.RefreshToken); err != nil {
			log.Printf("vercel: storing refresh token: %v", err)
		}
	}
	if err := s.st.SetUserSetting(u.ID, keyVercelTokenSource, "oauth"); err != nil {
		log.Printf("vercel: storing token source: %v", err)
	}
	http.Redirect(w, r, "/settings?page=vercel", http.StatusFound)
}

// handleVercelUser reports whether a token is configured and, when possible,
// the connected Vercel username.
func (s *Server) handleVercelUser(w http.ResponseWriter, r *http.Request) {
	userID := s.currentUser(r).ID
	if s.vercelToken(userID) == "" {
		writeJSON(w, http.StatusOK, map[string]any{"connected": false})
		return
	}
	login, err := s.vercelClient(userID).User(r.Context())
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"connected": false, "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"connected": true, "login": login})
}

// deployState tracks one in-flight (or finished) deploy per project.
type deployState struct {
	id         string // vercel_deploys row id (persists across restarts)
	mu         sync.Mutex
	startedAt  time.Time
	done       bool
	deployment *vercel.Deployment
	err        string
}

// maxDeployBytes caps the base64'd upload (Vercel's deployment API body limit
// is ~50 MB; base64 inflates 33%, so 35 MB of raw files stays under it).
const maxDeployBytes = 35 << 20

var deploySkipDirs = map[string]bool{
	".git":         true,
	"node_modules": true,
	".vercel":      true,
	".next":        true,
	".cache":       true,
}

var errDeployTooLarge = errors.New("project too large for a direct deploy")

// collectProjectFiles walks the project directory, skipping build/dependency
// dirs, and base64-ready byte slices with a total size cap.
func collectProjectFiles(root string) ([]vercel.DeployFile, error) {
	var files []vercel.DeployFile
	var total int64
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if path != root && deploySkipDirs[d.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		total += int64(len(data))
		if total > maxDeployBytes {
			return errDeployTooLarge
		}
		files = append(files, vercel.DeployFile{File: filepath.ToSlash(rel), Data: data})
		return nil
	})
	if errors.Is(err, errDeployTooLarge) {
		return nil, errDeployTooLarge
	}
	return files, err
}

var deployNameRe = regexp.MustCompile(`[^a-z0-9._-]+`)

// detectFramework tells Vercel which preset to build with, so it stops
// guessing (and often mis-configuring) modern projects. Signal files win;
// package.json dependencies are the fallback.
func detectFramework(root string) string {
	exact := []struct{ file, fw string }{
		{"next.config.js", "nextjs"},
		{"next.config.mjs", "nextjs"},
		{"next.config.ts", "nextjs"},
		{"nuxt.config.ts", "nuxtjs"},
		{"vite.config.ts", "vite"},
		{"vite.config.js", "vite"},
		{"svelte.config.js", "svelte"},
		{"gatsby-config.js", "gatsby"},
		{"astro.config.mjs", "astro"},
		{"angular.json", "angular"},
		{"remix.config.js", "remix"},
		{"docusaurus.config.js", "docusaurus"},
	}
	for _, e := range exact {
		if _, err := os.Stat(filepath.Join(root, e.file)); err == nil {
			return e.fw
		}
	}
	data, err := os.ReadFile(filepath.Join(root, "package.json"))
	if err != nil {
		return ""
	}
	var pkg struct {
		Dependencies    map[string]string `json:"dependencies"`
		DevDependencies map[string]string `json:"devDependencies"`
	}
	if err := json.Unmarshal(data, &pkg); err != nil {
		return ""
	}
	dep := func(name string) bool {
		if _, ok := pkg.Dependencies[name]; ok {
			return true
		}
		_, ok := pkg.DevDependencies[name]
		return ok
	}
	switch {
	case dep("next"):
		return "nextjs"
	case dep("@angular/core"):
		return "angular"
	case dep("svelte"):
		return "svelte"
	case dep("@sveltejs/kit"):
		return "sveltekit"
	case dep("astro"):
		return "astro"
	case dep("gatsby"):
		return "gatsby"
	case dep("vue"):
		return "vuejs"
	case dep("react"):
		return "create-react-app"
	case dep("vite"):
		return "vite"
	}
	return "" // let Vercel auto-detect
}

// slugify turns a project name into a valid Vercel project name.
func slugify(name string) string {
	s := strings.ToLower(strings.TrimSpace(name))
	s = deployNameRe.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-")
	if s == "" {
		return "v1-project"
	}
	return s
}

// vercelModeOff reports whether the user opted this project out of Vercel
// entirely (the Never selector). Auto and Always both allow the API — Auto
// only hides the header button until the workspace has a vercel.json.
func vercelModeOff(p *store.Project) bool {
	return p.VercelMode == "off"
}

// handleVercelDeploy starts a deploy of the project's files in the background
// and returns immediately; status is polled via handleVercelDeployments.
func (s *Server) handleVercelDeploy(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	if vercelModeOff(p) {
		writeError(w, http.StatusForbidden, "Vercel is disabled for this project")
		return
	}
	userID := s.currentUser(r).ID
	if s.vercelToken(userID) == "" {
		writeError(w, http.StatusBadRequest, "no Vercel token configured (connect Vercel in Settings)")
		return
	}
	var body struct {
		Target string `json:"target"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}
	if body.Target != "" && body.Target != "production" {
		writeError(w, http.StatusBadRequest, `target must be "production" or omitted`)
		return
	}
	state, run, err := s.beginVercelDeploy(p, userID, body.Target)
	if err != nil {
		if errors.Is(err, errDeployTooLarge) {
			writeError(w, http.StatusBadRequest, "project is too large for a direct Vercel deploy (35 MB cap — exclude build artifacts and retry)")
			return
		}
		writeError(w, http.StatusInternalServerError, "reading project files: "+err.Error())
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Minute)
		defer cancel()
		dep, derr := run(ctx)
		s.settleVercelDeploy(state, dep, derr)
	}()

	writeJSON(w, http.StatusAccepted, map[string]any{"started": true})
}

// beginVercelDeploy snapshots the project files, persists a deploy row and
// registers the in-memory state the UI polls, then returns the function that
// performs the deploy. The HTTP handler runs it detached; the agent's
// vercel_deploy tool runs it in-line so the model waits for the final state
// instead of polling.
func (s *Server) beginVercelDeploy(p *store.Project, userID, target string) (*deployState, func(context.Context) (*vercel.Deployment, error), error) {
	files, err := collectProjectFiles(p.Path)
	if err != nil {
		return nil, nil, err
	}
	// Persist the active deploy before the async work: the row survives
	// restarts, so an in-flight deploy is never silently lost from the UI.
	deployID := store.NewID()
	if err := s.st.CreateVercelDeploy(deployID, p.ID, userID, target); err != nil {
		log.Printf("vercel: persisting deploy: %v", err)
	}
	state := &deployState{id: deployID, startedAt: time.Now()}
	// One deploy slot per (project, user): concurrent deploys from different
	// accounts no longer clobber each other's state.
	deployKey := p.ID + ":" + userID
	s.vercelMu.Lock()
	s.vercelDeploys[deployKey] = state
	s.vercelMu.Unlock()

	framework := detectFramework(p.Path)
	client := s.vercelClient(userID)
	return state, func(ctx context.Context) (*vercel.Deployment, error) {
		return client.Deploy(ctx, vercelProjectName(p), files, target, framework)
	}, nil
}

// settleVercelDeploy records a finished deploy in both the in-memory state
// (what the UI polls) and the persisted row.
func (s *Server) settleVercelDeploy(state *deployState, dep *vercel.Deployment, derr error) {
	state.mu.Lock()
	state.done = true
	if derr != nil {
		state.err = derr.Error()
	} else {
		state.deployment = dep
	}
	state.mu.Unlock()
	finalState, errText, depID, url := store.VercelDeployError, "deploy failed", "", ""
	if derr == nil && dep != nil {
		finalState, errText, depID, url = store.VercelDeployReady, "", dep.ID, dep.URL
	} else if derr != nil {
		errText = derr.Error()
	}
	if uerr := s.st.UpdateVercelDeploy(state.id, finalState, errText, depID, url); uerr != nil {
		log.Printf("vercel: updating deploy row: %v", uerr)
	}
}

// agentVercelDeploy runs a deploy synchronously (the tool call blocks until the
// deployment finishes) and answers with the state the model can act on.
func (s *Server) agentVercelDeploy(ctx context.Context, p *store.Project, userID, target string) (string, error) {
	if target != "preview" && target != "production" {
		return "", fmt.Errorf(`target must be "preview" or "production"`)
	}
	state, run, err := s.beginVercelDeploy(p, userID, target)
	if err != nil {
		if errors.Is(err, errDeployTooLarge) {
			return "", errDeployTooLarge
		}
		return "", fmt.Errorf("reading project files: %w", err)
	}
	dep, derr := run(ctx)
	s.settleVercelDeploy(state, dep, derr)
	if derr != nil {
		return "", derr
	}
	// A first deploy of an unlinked project is the create case: the deployment
	// made a Vercel project named after this one; record the link so the header
	// menu and later deploys target it by name even after a v1-side rename.
	if p.VercelProject == "" {
		if err := s.st.SetProjectVercelProject(p.ID, vercelProjectName(p)); err != nil {
			log.Printf("vercel: recording project link: %v", err)
		}
	}
	out, merr := json.Marshal(map[string]any{
		"ok":         true,
		"state":      dep.State,
		"url":        dep.URL,
		"id":         dep.ID,
		"target":     target,
		"project":    vercelProjectName(p),
		"production": dep.Production,
	})
	if merr != nil {
		return "", merr
	}
	return string(out), nil
}

// agentVercelStatus reports the active deployment and the recent ones, in the
// same shape the header menu polls but as one model-readable JSON blob.
func (s *Server) agentVercelStatus(ctx context.Context, p *store.Project, userID string) (string, error) {
	active := s.vercelActiveState(p, userID)
	body := map[string]any{"active": active, "project": vercelProjectName(p)}
	deps, derr := s.vercelClient(userID).ListDeployments(ctx, vercelProjectName(p), 5)
	if derr != nil {
		body["error"] = derr.Error()
	} else {
		body["recent"] = deps
	}
	out, merr := json.Marshal(body)
	if merr != nil {
		return "", merr
	}
	return string(out), nil
}

// agentVercelTools wires the agent's vercel_deploy and vercel_status tools to
// this project and user. Nil when there is no token or the project opted out
// (Vercel → Never), which is what keeps the tools out of the toolset.
func (s *Server) agentVercelTools(p *store.Project, userID string) *agent.VercelTools {
	if vercelModeOff(p) || s.vercelToken(userID) == "" {
		return nil
	}
	return &agent.VercelTools{
		Deploy: func(ctx context.Context, target string) (string, error) {
			return s.agentVercelDeploy(ctx, p, userID, target)
		},
		Status: func(ctx context.Context) (string, error) {
			return s.agentVercelStatus(ctx, p, userID)
		},
	}
}

// repoSlugRe pulls "owner/name" out of a GitHub remote URL, in either the https
// or the ssh form. Vercel's API wants the slug, and repoUrl is whatever the user
// connected the project with.
var repoSlugRe = regexp.MustCompile(`github\.com[:/]+([^/]+)/([^/]+?)(?:\.git)?/?$`)

func repoSlug(repoURL string) string {
	m := repoSlugRe.FindStringSubmatch(strings.TrimSpace(repoURL))
	if m == nil {
		return ""
	}
	return m[1] + "/" + m[2]
}

// vercelProjectName is the Vercel project a v1 project deploys to: the one an
// import linked it to, or a project named after the v1 project.
func vercelProjectName(p *store.Project) string {
	if p.VercelProject != "" {
		return p.VercelProject
	}
	return slugify(p.Name)
}

// handleVercelImport links this project's GitHub repository to a Vercel project,
// so Vercel builds from git rather than from an upload of the working tree. The
// repository comes from the remote the project is connected to, and the Vercel
// project takes the v1 project's name unless another is given.
func (s *Server) handleVercelImport(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	if vercelModeOff(p) {
		writeError(w, http.StatusForbidden, "Vercel is disabled for this project")
		return
	}
	userID := s.currentUser(r).ID
	if s.vercelToken(userID) == "" {
		writeError(w, http.StatusBadRequest, "no Vercel token configured (connect Vercel in Settings)")
		return
	}
	slug := repoSlug(p.RepoURL)
	if slug == "" {
		writeError(w, http.StatusBadRequest, "this project has no GitHub repository connected")
		return
	}
	var body struct {
		Name string `json:"name"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}
	name := slugify(strings.TrimSpace(body.Name))
	if name == "" {
		name = slugify(p.Name)
	}
	if name == "" {
		writeError(w, http.StatusBadRequest, "a Vercel project name is required")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	proj, err := s.vercelClient(userID).ImportProject(ctx, name, slug)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	// Record the link, so deploys and the deployment list target this project
	// rather than one merely named after the v1 project.
	if err := s.st.SetProjectVercelProject(p.ID, proj.Name); err != nil {
		log.Printf("vercel: recording imported project: %v", err)
	}
	writeJSON(w, http.StatusOK, map[string]any{"project": proj.Name, "repo": slug})
}

// vercelActiveState resolves what the UI (and the agent's vercel_status
// tool) should show as the active deployment: the in-flight one, or the last
// persisted row when nothing is in memory.
func (s *Server) vercelActiveState(p *store.Project, userID string) any {
	s.vercelMu.Lock()
	st := s.vercelDeploys[p.ID+":"+userID]
	s.vercelMu.Unlock()

	var active any
	if st != nil {
		st.mu.Lock()
		switch {
		case !st.done:
			active = map[string]any{"state": "BUILDING", "startedAt": st.startedAt}
		case st.err != "":
			active = map[string]any{"state": "ERROR", "error": st.err}
		default:
			active = st.deployment
		}
		st.mu.Unlock()
	}
	if active == nil {
		// Fresh process (or nothing in memory): resurrect the last persisted
		// attempt so an interrupted deploy shows as ERROR instead of
		// vanishing; terminal rows are surfaced too.
		if row, err := s.st.LatestVercelDeploy(p.ID, userID); err == nil && row != nil {
			switch row.State {
			case store.VercelDeployBuilding:
				active = map[string]any{"state": "BUILDING", "startedAt": time.Unix(row.CreatedAt, 0)}
			case store.VercelDeployError:
				active = map[string]any{"state": "ERROR", "error": row.Error}
			case store.VercelDeployReady:
				active = map[string]any{
					"id":        row.DeploymentID,
					"state":     "READY",
					"url":       row.URL,
					"createdAt": row.CreatedAt,
				}
			}
		}
	}
	return active
}

// handleVercelDeployments reports the active deploy (in-memory) plus the
// recent deployments from the Vercel API.
func (s *Server) handleVercelDeployments(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	if vercelModeOff(p) {
		writeError(w, http.StatusForbidden, "Vercel is disabled for this project")
		return
	}
	userID := s.currentUser(r).ID
	active := s.vercelActiveState(p, userID)

	recent := []vercel.Deployment{}
	if s.vercelToken(userID) != "" {
		deps, err := s.vercelClient(userID).ListDeployments(r.Context(), vercelProjectName(p), 10)
		if err != nil {
			writeJSON(w, http.StatusOK, map[string]any{
				"connected": true,
				"active":    active,
				"recent":    recent,
				"error":     err.Error(),
			})
			return
		}
		recent = deps
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"connected": s.vercelToken(userID) != "",
		"active":    active,
		"recent":    recent,
	})
}
