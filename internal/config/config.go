// Package config reads environment configuration once at startup.
package config

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Config holds all process configuration, read once from the environment.
type Config struct {
	Port                     int
	DataDir                  string
	AuthDisabled             bool
	Password                 string
	AllowSignup              bool
	OpenAIKey                string
	OpenAIBase               string
	Model                    string
	GitHubToken              string
	GitHubOAuthClientID      string
	GitHubOAuthClientSecret  string
	VercelToken              string
	VercelClientID           string
	VercelClientSecret       string
	VercelRefreshToken       string
	VercelRedirectURI        string
	MCPRedirectURI           string
	AuthOIDCEnabled          bool
	OIDCIssuer               string
	OIDCClientID             string
	OIDCClientSecret         string
	OIDCRedirectURI          string
	OIDCAllowedEmails        []string
	OIDCAdminEmails          []string
	MaxPreviews              int
	ContextBudget            int
	ContextThreshold         float64
	SystemPrompt             string
	Version                  string
	Commit                   string
	MaxConcurrentRunsPerUser int
	TurnSoftTimeout          time.Duration
	TurnHardTimeout          time.Duration
	VerifyEnabled            bool
	AutoPlan                 bool

	// Harness selects the chat harness: "go" (the built-in agent loop) or
	// "pi" (the pi-durable sidecar). Unknown values fall back to "go".
	HarnessMode string
	// SidecarCmd is the runtime executable for the sidecar (V1_SIDECAR_CMD).
	SidecarCmd string
	// SidecarScript is the sidecar entrypoint (V1_SIDECAR_SCRIPT); empty
	// means "<dir of the v1 binary>/sidecar/dist/host.js".
	SidecarScript string
	// SidecarSocket is the Unix socket the sidecar listens on.
	SidecarSocket string
	// HarnessDB is the pi-durable store path.
	HarnessDB string
	// MaxSidecarRestarts bounds restarts of a crashing sidecar.
	MaxSidecarRestarts int
	// HarnessDebug logs every agent event the sidecar forwards
	// (V1_HARNESS_DEBUG), for diagnosing the translation.
	HarnessDebug bool
}

// Load reads configuration from environment variables.
func Load(version, commit string) Config {
	c := Config{
		Port:                     8080,
		DataDir:                  "./data",
		OpenAIBase:               "https://api.openai.com/v1",
		Model:                    "gpt-4o",
		MaxPreviews:              3,
		ContextBudget:            12000,
		ContextThreshold:         0.80,
		Version:                  version,
		Commit:                   commit,
		MaxConcurrentRunsPerUser: 2,
		TurnSoftTimeout:          5 * time.Minute,
		TurnHardTimeout:          10 * time.Minute,
		VerifyEnabled:            true,
		AutoPlan:                 true,
		HarnessMode:              HarnessPi,
		SidecarCmd:               "node",
		MaxSidecarRestarts:       3,
	}
	if v := os.Getenv("V1_PORT"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 && n < 65536 {
			c.Port = n
		}
	}
	if v := os.Getenv("V1_DATA_DIR"); v != "" {
		c.DataDir = v
	}
	if v := os.Getenv("V1_AUTH_DISABLED"); v == "true" || v == "1" || v == "yes" {
		c.AuthDisabled = true
	}
	c.Password = os.Getenv("V1_PASSWORD")
	if v := os.Getenv("V1_ALLOW_SIGNUP"); v == "true" || v == "1" || v == "yes" {
		c.AllowSignup = true
	}
	c.OpenAIKey = os.Getenv("OPENAI_API_KEY")
	if v := os.Getenv("OPENAI_BASE_URL"); v != "" {
		c.OpenAIBase = v
	}
	if v := os.Getenv("V1_MODEL"); v != "" {
		c.Model = v
	}
	if v := os.Getenv("V1_GITHUB_TOKEN"); v != "" {
		c.GitHubToken = v
	} else {
		c.GitHubToken = os.Getenv("GITHUB_TOKEN")
	}
	c.GitHubOAuthClientID = os.Getenv("V1_GITHUB_OAUTH_CLIENT_ID")
	c.GitHubOAuthClientSecret = os.Getenv("V1_GITHUB_OAUTH_CLIENT_SECRET")
	c.VercelToken = os.Getenv("V1_VERCEL_TOKEN")
	c.VercelClientID = os.Getenv("V1_VERCEL_CLIENT_ID")
	c.VercelClientSecret = os.Getenv("V1_VERCEL_CLIENT_SECRET")
	c.VercelRefreshToken = os.Getenv("V1_VERCEL_REFRESH_TOKEN")
	c.VercelRedirectURI = os.Getenv("V1_VERCEL_REDIRECT_URI")
	c.MCPRedirectURI = os.Getenv("V1_MCP_REDIRECT_URI")
	if v := os.Getenv("V1_AUTH_OIDC_ENABLED"); v == "true" || v == "1" || v == "yes" {
		c.AuthOIDCEnabled = true
	}
	c.OIDCIssuer = os.Getenv("V1_OIDC_ISSUER")
	c.OIDCClientID = os.Getenv("V1_OIDC_CLIENT_ID")
	c.OIDCClientSecret = os.Getenv("V1_OIDC_CLIENT_SECRET")
	c.OIDCRedirectURI = os.Getenv("V1_OIDC_REDIRECT_URI")
	if v := os.Getenv("V1_OIDC_ALLOWED_EMAILS"); v != "" {
		for _, part := range strings.Split(v, ",") {
			if e := strings.TrimSpace(part); e != "" {
				c.OIDCAllowedEmails = append(c.OIDCAllowedEmails, e)
			}
		}
	}
	if v := os.Getenv("V1_OIDC_ADMIN_EMAILS"); v != "" {
		for _, part := range strings.Split(v, ",") {
			if e := strings.TrimSpace(part); e != "" {
				c.OIDCAdminEmails = append(c.OIDCAdminEmails, e)
			}
		}
	}
	if v := os.Getenv("V1_MAX_PREVIEWS"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			c.MaxPreviews = n
		}
	}
	if v := os.Getenv("V1_CONTEXT_BUDGET"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			c.ContextBudget = n
		}
	}
	if v := os.Getenv("V1_CONTEXT_THRESHOLD"); v != "" {
		if n, err := strconv.ParseFloat(v, 64); err == nil && n > 0 && n <= 1 {
			c.ContextThreshold = n
		}
	}
	if v := os.Getenv("V1_MAX_CONCURRENT_RUNS_PER_USER"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			c.MaxConcurrentRunsPerUser = n
		}
	}
	if v := os.Getenv("V1_TURN_SOFT_TIMEOUT"); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
			c.TurnSoftTimeout = d
		}
	}
	if v := os.Getenv("V1_TURN_HARD_TIMEOUT"); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
			c.TurnHardTimeout = d
		}
	}
	if v := os.Getenv("V1_AUTO_PLAN"); v != "" {
		c.AutoPlan = v == "1" || strings.EqualFold(v, "true")
	}
	c.SystemPrompt = os.Getenv("V1_SYSTEM_PROMPT")

	if v := strings.ToLower(strings.TrimSpace(os.Getenv("V1_HARNESS"))); v == HarnessPi || v == HarnessGo {
		c.HarnessMode = v
	}
	if v := os.Getenv("V1_SIDECAR_CMD"); v != "" {
		c.SidecarCmd = v
	}
	c.SidecarScript = os.Getenv("V1_SIDECAR_SCRIPT")
	if v := os.Getenv("V1_SIDECAR_SOCKET"); v != "" {
		c.SidecarSocket = v
	} else {
		c.SidecarSocket = filepath.Join(c.DataDir, "harness.sock")
	}
	if v := os.Getenv("V1_HARNESS_DB"); v != "" {
		c.HarnessDB = v
	} else {
		c.HarnessDB = filepath.Join(c.DataDir, "harness.sqlite")
	}
	if v := os.Getenv("V1_SIDECAR_MAX_RESTARTS"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 0 {
			c.MaxSidecarRestarts = n
		}
	}
	if v := os.Getenv("V1_HARNESS_DEBUG"); v == "true" || v == "1" || v == "yes" {
		c.HarnessDebug = true
	}
	return c
}

// Harness modes.
const (
	// HarnessPi is the pi-durable sidecar; it is the default.
	HarnessPi = "pi"
	// HarnessGo is v1's built-in agent loop, kept as the escape hatch.
	HarnessGo = "go"
)

// HarnessEnabled reports whether the pi-durable sidecar should be started.
func (c Config) HarnessEnabled() bool { return c.HarnessMode == HarnessPi }
