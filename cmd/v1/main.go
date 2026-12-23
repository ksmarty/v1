// v1 is a self-hosted AI web-app builder. It runs as a single binary that
// serves the web UI, the HTTP API, project previews and terminals.
package main

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"sync"
	"syscall"
	"time"

	"v1/internal/config"
	"v1/internal/harness"
	"v1/internal/sanitize"
	"v1/internal/screenshot"
	"v1/internal/server"
	"v1/internal/store"
)

// version and commit are overridden at build time via -ldflags
// "-X main.version=... -X main.commit=...".
var (
	version = "dev"
	commit  = "dev"
)

// init falls back to the VCS revision stamped into the binary by the Go
// toolchain (present when building from a git checkout), so plain `go build`
// and `go run` still report a useful commit.
func init() {
	if commit != "dev" {
		return
	}
	if bi, ok := debug.ReadBuildInfo(); ok {
		for _, s := range bi.Settings {
			if s.Key == "vcs.revision" && len(s.Value) >= 7 {
				commit = s.Value[:7]
				break
			}
		}
	}
}

func main() {
	cfg := config.Load(version, commit)

	// Register v1's own credentials so they are redacted from anything on its way
	// to a provider. An agent can read a secret from anywhere — a project's .env,
	// /proc/1/environ — and whatever it prints is persisted and sent to the model;
	// matching on the value is what reliably stops that.
	sanitize.SetSecrets(
		cfg.Password,
		cfg.GitHubToken,
		cfg.GitHubOAuthClientSecret,
		cfg.VercelToken,
		cfg.VercelClientSecret,
		cfg.VercelRefreshToken,
		cfg.OIDCClientSecret,
		cfg.OpenAIKey,
	)

	storeStart := time.Now()
	st, err := store.Open(cfg.DataDir)
	if err != nil {
		log.Fatalf("open store: %v", err)
	}
	log.Printf("store: opened %s in %s", filepath.Join(cfg.DataDir, "v1.db"), time.Since(storeStart).Round(time.Millisecond))

	srv := server.New(cfg, st)
	httpSrv := &http.Server{
		Addr:    fmt.Sprintf(":%d", cfg.Port),
		Handler: srv.Handler(),
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// Idle ephemeral chats are archived on a timer as well as on the dashboard
	// list, so they disappear even when nobody is looking.
	srv.StartEphemeralSweeper(ctx)

	// GitHub's OAuth scope catalog is fetched from its docs at startup so the
	// scope picker is populated without a hardcoded list.
	srv.LoadGitHubScopes(ctx)

	// The pi-durable sidecar starts in the background so HTTP and the SPA are
	// available immediately instead of waiting on Node's startup. Chat waits on
	// harnessReady (see Server.waitHarness); a failed startup is reported in
	// /api/healthz and on the first turn rather than silently falling back to
	// the Go loop.
	harnessDone := make(chan struct{})
	var (
		supMu sync.Mutex
		sup   *harness.Supervisor
	)
	go func() {
		defer close(harnessDone)
		started, err := startHarness(ctx, cfg)
		if err != nil {
			if ctx.Err() != nil {
				srv.SetHarnessError(err)
				return
			}
			log.Printf("harness startup failed: %v\n\nThe pi-durable sidecar is the default chat harness. Install its\ndependencies with `make sidecar-deps`, or set V1_HARNESS=go to run the\nbuilt-in agent loop instead.", err)
			srv.SetHarnessError(err)
			return
		}
		if started != nil {
			supMu.Lock()
			sup = started
			supMu.Unlock()
			// The bridge routes the sidecar's host-tool calls back into v1's tools
			// and turns its agent events into the chat client's SSE events.
			srv.SetHarness(harness.NewBridge(started, log.Printf))
			log.Printf("harness: pi-durable sidecar ready")
		}
	}()

	// Headless Chrome is only needed for screenshots; launch it in the
	// background so the first screenshot_app call does not wait on it.
	go func() {
		if err := screenshot.Prewarm(); err != nil {
			log.Printf("screenshot: Chrome prewarm failed (will retry on first capture): %v", err)
		}
	}()

	go func() {
		log.Printf("v1 %s (%s) listening on :%d (data dir: %s)", version, commit, cfg.Port, cfg.DataDir)
		if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("http server: %v", err)
		}
	}()

	<-ctx.Done()
	log.Println("shutting down...")

	// A chat mid-generation is not something to cut off: the sidecar owns the
	// turn, and the user would come back to a truncated answer and an error row.
	// Wait for running turns before tearing anything down. Docker decides the real
	// deadline — it SIGKILLs after its stop timeout unless the compose file raises
	// stop_grace_period, which the checked-in one does.
	if n := srv.WaitForTurns(10 * time.Minute); n > 0 {
		log.Printf("shutdown: %d chat turn(s) still running, shutting down anyway", n)
	}

	// Stop previews and terminals first, then drain HTTP, then close the DB.
	srv.Shutdown()
	shCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := httpSrv.Shutdown(shCtx); err != nil {
		log.Printf("http shutdown: %v", err)
	}
	// The sidecar holds the durable transcript open, so it stops before the
	// store closes. Wait for a startup still in flight first so it cannot open
	// the DB after the store is closed.
	<-harnessDone
	supMu.Lock()
	sp := sup
	supMu.Unlock()
	if sp != nil {
		if err := sp.Close(); err != nil {
			log.Printf("harness shutdown: %v", err)
		}
	}
	if err := st.Close(); err != nil {
		log.Printf("store close: %v", err)
	}
}

// startHarness launches the pi-durable sidecar when the pi harness is selected
// (the default) and returns
// nil otherwise, so the default configuration keeps running the Go agent loop.
func startHarness(ctx context.Context, cfg config.Config) (*harness.Supervisor, error) {
	if !cfg.HarnessEnabled() {
		log.Printf("harness: built-in Go agent loop (V1_HARNESS=go); the pi-durable sidecar is the default")
		return nil, nil
	}
	sup := harness.New(harness.Options{
		Command: cfg.SidecarCmd,
		Script:  sidecarScript(cfg),
		Socket:  cfg.SidecarSocket,
		DBPath:  cfg.HarnessDB,
		// The agent extensions v1 ships and the ones a user writes both live
		// under the data volume, so the sidecar is told where to load them.
		ExtensionsDir: filepath.Join(cfg.DataDir, "extensions"),
		ClientVersion: fmt.Sprintf("v1/%s", version),
		MaxRestarts:   cfg.MaxSidecarRestarts,
		Logf:          log.Printf,
	})
	if err := sup.Start(ctx); err != nil {
		return nil, err
	}
	return sup, nil
}

// sidecarScript resolves the sidecar entrypoint: an explicit
// V1_SIDECAR_SCRIPT wins, then the copy shipped next to the v1 binary, then
// the repo checkout (for `make dev-backend`). The sidecar is plain ESM, so
// `src/host.js` is the real entrypoint; `dist/host.js` is preferred when a
// bundled copy exists.
func sidecarScript(cfg config.Config) string {
	if cfg.SidecarScript != "" {
		return cfg.SidecarScript
	}
	roots := []string{"sidecar"}
	if exe, err := os.Executable(); err == nil {
		roots = append([]string{filepath.Join(filepath.Dir(exe), "sidecar")}, roots...)
	}
	for _, root := range roots {
		for _, name := range []string{"dist/host.js", "src/host.js"} {
			candidate := filepath.Join(root, filepath.FromSlash(name))
			if _, err := os.Stat(candidate); err == nil {
				return candidate
			}
		}
	}
	return filepath.Join("sidecar", "src", "host.js")
}
