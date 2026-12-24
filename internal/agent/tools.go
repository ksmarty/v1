package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/net/html"

	"v1/internal/credentials"
	"v1/internal/embed"
	"v1/internal/llm"
	"v1/internal/mcp"
	"v1/internal/memory"
	"v1/internal/sanitize"
	"v1/internal/skills"
	"v1/internal/store"
	"v1/internal/websearch"
)

// PreviewStarter starts or restarts a project's preview and returns its URL.
type PreviewStarter interface {
	Start(projectID, dir, previewCommand string) (string, error)
	Restart(projectID, dir, previewCommand string) (string, error)
}

// maxVerifyOutput caps each verification step's captured output (the model
// gets the interesting tail, not megabytes of logs).
const maxVerifyOutput = 32 << 10

// verifyStep is one pipeline stage: install, lint, typecheck, build, test,
// secrets-scan, preview. Skipped stages don't count against ok.
type verifyStep struct {
	Name    string `json:"name"`
	Success bool   `json:"success"`
	Skipped bool   `json:"skipped"`
	Output  string `json:"output,omitempty"`
	DurMS   int64  `json:"durationMs"`
}

// verifyReport is the structured result of the verify_project tool.
type verifyReport struct {
	OK          bool         `json:"ok"`
	ProjectType string       `json:"projectType"`
	Steps       []verifyStep `json:"steps"`
	Errors      []string     `json:"errors"`
	Suggestions []string     `json:"suggestions"`
}

// Executor executes agent tool calls against a project workspace.
type Executor struct {
	Root           string
	ProjectID      string
	SessionID      string // chat session the turn belongs to (background jobs)
	PreviewCommand string
	Previews       PreviewStarter
	// PreviewURL, when non-nil, resolves the live preview URL for the
	// verify_project health check. Nil skips the preview step.
	PreviewURL func() string
	Store      *store.Store
	Background *BackgroundManager // detached commands (run_command_background)
	// BackgroundNotify persists a finished background command's result into
	// the chat transcript (wired by the server).
	BackgroundNotify func(*BackgroundJob)
	// OnBackgroundStarted notifies the UI when a background command has been
	// dispatched (single arg: the job's short id), so it can show a live
	// "running" indicator until the result lands.
	OnBackgroundStarted func(string)
	OnTodos             func([]store.Todo)
	OnMemories          func([]store.Memory)
	OnFileChange        func()
	// OnProjectRename notifies the UI when set_project_name renames the
	// project (nil when the turn cannot rename).
	OnProjectRename func(string)
	// OnSessionRename notifies the UI when set_session_name renames the
	// current chat session (nil when the turn cannot rename).
	OnSessionRename func(string)
	MCP             *mcp.Manager // optional: namespaced mcp_<server>_<tool> tools
	// MCPAllowed is the effective set of MCP servers enabled for this
	// project. Nil lets every configured server through (callers that did not
	// resolve project overrides).
	MCPAllowed map[string]bool
	Perm       Resolver // optional: gates tool calls via allow/deny/ask
	PlanMode   bool     // read-only planning turn: state-changing tools refused
	// Credentials are the project's enabled credentials, passed to child
	// command environments and listed (names/env only) by the credentials tool.
	Credentials []credentials.Credential
	// Skills are the project's enabled skills; use_skill loads their full
	// instructions from SkillsRoot on demand.
	Skills     []skills.Skill
	SkillsRoot string
	// DisabledTools are builtin tool names turned off in Settings; calls are
	// refused even if the model somehow sends one.
	DisabledTools map[string]bool
	GithubToken   string // user's GitHub token for the git tool's remote ops
	// WebSearchKey is the user's LangSearch API key. Empty means the web_search
	// tool was not advertised for this turn.
	WebSearchKey string
	// EmbedConfig is the user's embedding provider. When it is not Enabled,
	// memory retrieval ranks lexically, which is what v1 did before embeddings
	// existed. embedC caches the client for the turn.
	EmbedConfig embed.Config
	embedC      *embed.Client
	// CreateExtension installs an extension the agent wrote (the
	// create_extension tool): it validates, writes, enables and reloads. Nil
	// when extensions are unavailable, and the tool then says so.
	CreateExtension func(ctx context.Context, id, description, version, changelog, source string) (string, error)
	// CreateSkill installs a skill the agent wrote (the create_skill tool): it
	// validates, writes the SKILL.md, enables it and updates the installed list.
	// Nil when skills are unavailable, and the tool then says so.
	CreateSkill func(ctx context.Context, id, description, version, changelog, content string) (string, error)
	// ListExtensions reports what is installed and loaded (the list_extensions
	// tool), so the agent can confirm an install without inspecting the host.
	ListExtensions func(ctx context.Context) (string, error)
	// Vercel, when non-nil, gives the turn the vercel_deploy and
	// vercel_status tools: deploys go through the user's connected account,
	// scoped to the current project. Nil (no token, or the project's Vercel
	// selector is "off") means the tools are not advertised at all.
	Vercel *VercelTools
	// OnAsk asks the user one or more questions and waits for the answer
	// (the ask_user tool); nil when the turn cannot prompt.
	OnAsk func(ctx context.Context, questions []AskQuestion) (AskResponse, error)
	// AskTimeout bounds ask_user's wait for an answer; 0 uses
	// DefaultAskTimeout. The user can always answer sooner.
	AskTimeout time.Duration
	// askPending tracks the questions this turn is still waiting on, so a
	// second call asking the same thing waits for the same answer instead of
	// putting a duplicate question in front of the user.
	askPending map[string]chan struct{}
	// askCache remembers answered questions during the turn so the agent
	// can't pester the user with the same question twice.
	askCache map[string]string
	// Screenshot captures the app preview as a PNG (nil when the model cannot
	// read images). PendingImage carries the PNG from a screenshot_app call to
	// the agent loop, which attaches it to the conversation.
	Screenshot   func(ctx context.Context, path string) ([]byte, error)
	PendingImage []byte
	// RenderPage renders a URL in headless Chrome and returns the rendered
	// HTML — the fetch_url tool falls back to it for JS-rendered pages whose
	// static response carries no readable text.
	RenderPage func(ctx context.Context, url string) (string, error)
	// FetchGuard validates URLs before fetch_url touches them. When nil, the
	// built-in guard applies: http/https only, loopback and link-local
	// addresses rejected (the fetch runs server-side, so a project must not
	// reach the v1 instance or other previews through it).
	FetchGuard func(rawURL string) error
	// DialContext, when set, is used for fetch_url connections (tests, custom
	// proxies). Nil uses the hardened dialer that re-resolves and validates
	// the host at connect time.
	DialContext func(ctx context.Context, network, addr string) (net.Conn, error)
}

// VercelTools is the server-side half of the agent's Vercel tools: the server
// owns the token, the deploy rows and the UI polling state, so the agent
// package stays free of the Vercel client. Both functions return the
// model-visible JSON result verbatim.
type VercelTools struct {
	// Deploy runs a full deploy of the current project's files and waits for
	// it to finish; target is "preview" or "production".
	Deploy func(ctx context.Context, target string) (string, error)
	// Status reports the active deployment and the recent ones.
	Status func(ctx context.Context) (string, error)
}

// planBlockedTools: state-changing tools that are refused in plan mode.
var planBlockedTools = map[string]bool{
	"write_file":             true,
	"edit_file":              true,
	"delete_file":            true,
	"move_file":              true,
	"run_command":            true,
	"git":                    true,
	"run_container":          true,
	"restart_preview":        true,
	"screenshot_app":         true,
	"set_todos":              true,
	"set_project_name":       true,
	"set_session_name":       true,
	"run_command_background": true,
	"vercel_deploy":          true,
	"remember":               true,
	"forget":                 true,
	"create_extension":       true,
	"create_skill":           true,
}

// planSafeTools filters a tool list down to the read-only ones for plan mode.
func planSafeTools(in []llm.Tool) []llm.Tool {
	out := make([]llm.Tool, 0, len(in))
	for _, t := range in {
		if planBlockedTools[t.Function.Name] {
			continue
		}
		out = append(out, t)
	}
	return out
}

// Execute runs one tool call and returns the result string fed back to the LLM.
// Execute runs a tool and returns its model-visible result. It is the shape
// most callers want; ExecuteWithDisplay adds the chat's presentation payload.
func (e *Executor) Execute(ctx context.Context, name, argsJSON string) (string, error) {
	out, _, err := e.ExecuteWithDisplay(ctx, name, argsJSON)
	return out, err
}

// ExecuteWithDisplay runs a tool and returns its model-visible result plus, for
// the few tools whose result is a machine-readable envelope, a display payload
// the chat renders in place of that envelope. The model always receives the raw
// result; Display is presentation only.
func (e *Executor) ExecuteWithDisplay(ctx context.Context, name, argsJSON string) (string, json.RawMessage, error) {
	out, err := e.execute(ctx, name, argsJSON)
	if err != nil {
		return out, nil, err
	}
	return out, toolDisplay(name, out), nil
}

// toolDisplay builds the human-readable payload for a tool whose model-visible
// result is JSON. A tool with a dedicated frontend renderer, or one whose
// result already reads as text, returns nil and the UI falls back to it.
func toolDisplay(name, out string) json.RawMessage {
	switch name {
	case "ask_user":
		var r struct {
			Answer     string      `json:"answer"`
			Options    []string    `json:"options"`
			Text       string      `json:"text"`
			Answers    []AskAnswer `json:"answers"`
			GlobalNote string      `json:"globalNote"`
		}
		if json.Unmarshal([]byte(out), &r) != nil {
			return nil
		}
		answers := r.Answers
		if len(answers) == 0 && r.Answer != "" {
			answers = []AskAnswer{{Answer: r.Answer, Options: r.Options, Text: r.Text}}
		}
		// An older stored result kept the [{question,answer}] array as the answer
		// string; unwrap it so the display carries the answers, not JSON.
		answers = unwrapAskAnswers(answers)
		if len(answers) == 0 {
			return nil
		}
		return displayJSON(map[string]any{"kind": "answers", "answers": answers, "globalNote": r.GlobalNote})
	case "list_files":
		var r struct {
			Files     []string `json:"files"`
			Truncated bool     `json:"truncated"`
		}
		if json.Unmarshal([]byte(out), &r) != nil {
			return nil
		}
		return displayJSON(map[string]any{
			"kind":      "files",
			"count":     len(r.Files),
			"files":     r.Files,
			"truncated": r.Truncated,
		})
	case "fetch_url":
		// The model gets the whole page; the chat shows a readable preview so a
		// large fetch does not double its weight in the transcript.
		var r struct {
			URL  string `json:"url"`
			Text string `json:"text"`
		}
		if json.Unmarshal([]byte(out), &r) != nil || r.Text == "" {
			return nil
		}
		text, truncated := capDisplayText(r.Text, 4000)
		return displayJSON(map[string]any{
			"kind":      "text",
			"label":     r.URL,
			"text":      text,
			"truncated": truncated,
		})
	case "web_search":
		var r struct {
			Query string `json:"query"`
			Text  string `json:"text"`
		}
		if json.Unmarshal([]byte(out), &r) != nil || r.Text == "" {
			return nil
		}
		text, truncated := capDisplayText(r.Text, 4000)
		return displayJSON(map[string]any{
			"kind":      "text",
			"label":     r.Query,
			"text":      text,
			"truncated": truncated,
		})
	case "create_extension", "create_skill":
		// The result is a readable install summary; lift out the version,
		// changelog and diff so the chat shows an extension/skill card with what
		// changed instead of the raw message. Unwrap the {"message":...} envelope
		// first: the summary's newlines are JSON-escaped inside it.
		kind := "extension"
		if name == "create_skill" {
			kind = "skill"
		}
		msg := messageOf(out)
		version := betweenStrings(msg, "version ", " and enabled it")
		changelog := lineAfter(msg, "changelog: ")
		var diff string
		if i := strings.Index(msg, "\nchanges:\n"); i >= 0 {
			diff = strings.TrimRight(msg[i+len("\nchanges:\n"):], "\n")
		}
		if version == "" && changelog == "" {
			return nil
		}
		return displayJSON(map[string]any{
			"kind":      kind,
			"version":   version,
			"changelog": changelog,
			"diff":      diff,
		})
	}
	return nil
}

// betweenStrings returns the text between the first start and the next end, or
// "" when either is missing. It is used to lift a field out of a readable
// message (create_extension's install summary) for the chat's display payload.
func betweenStrings(s, start, end string) string {
	i := strings.Index(s, start)
	if i < 0 {
		return ""
	}
	s = s[i+len(start):]
	if j := strings.Index(s, end); j >= 0 {
		s = s[:j]
	}
	return strings.TrimSpace(s)
}

// lineAfter returns the rest of the first line that starts with prefix.
func lineAfter(s, prefix string) string {
	for _, line := range strings.Split(s, "\n") {
		if strings.HasPrefix(line, prefix) {
			return strings.TrimSpace(strings.TrimPrefix(line, prefix))
		}
	}
	return ""
}

// capDisplayText returns at most n bytes of s, cut on a rune boundary, and
// whether anything was dropped.
func capDisplayText(s string, n int) (string, bool) {
	if len(s) <= n {
		return s, false
	}
	return strings.ToValidUTF8(s[:n], ""), true
}

func displayJSON(v map[string]any) json.RawMessage {
	b, err := json.Marshal(v)
	if err != nil {
		return nil
	}
	return b
}

// unwrapAskAnswers replaces an answer that is itself a JSON [{question,answer}]
// array (an older client stored the raw response payload) with the answers it
// contains, so the display never carries the JSON envelope.
func unwrapAskAnswers(answers []AskAnswer) []AskAnswer {
	out := make([]AskAnswer, 0, len(answers))
	for _, a := range answers {
		var nested []AskAnswer
		if json.Unmarshal([]byte(a.Answer), &nested) == nil && len(nested) > 0 {
			out = append(out, nested...)
			continue
		}
		out = append(out, a)
	}
	return out
}

func (e *Executor) execute(ctx context.Context, name, argsJSON string) (string, error) {
	if e.DisabledTools[name] {
		return "", fmt.Errorf("%s is disabled in Settings → Tools & permissions → Tools", name)
	}
	if e.PlanMode && (planBlockedTools[name] || strings.HasPrefix(name, "mcp_")) {
		return "", fmt.Errorf("%s is not available in plan mode — planning only reads files and pages", name)
	}
	switch name {
	case "list_files":
		return e.listFiles(argsJSON)
	case "search_files":
		return e.searchFiles(ctx, argsJSON)
	case "read_file":
		return e.readFile(argsJSON)
	case "write_file":
		return e.writeFile(argsJSON)
	case "edit_file":
		return e.editFile(argsJSON)
	case "delete_file":
		return e.deleteFile(argsJSON)
	case "move_file":
		return e.moveFile(argsJSON)
	case "fetch_url":
		return e.fetchURL(ctx, argsJSON)
	case "web_search":
		return e.webSearch(ctx, argsJSON)
	case "vercel_deploy":
		return e.vercelDeploy(ctx, argsJSON)
	case "vercel_status":
		return e.vercelStatus(ctx)
	case "run_command":
		return e.runCommand(ctx, argsJSON)
	case "credentials":
		return e.credentialsTool()
	case "use_skill":
		return e.useSkill(argsJSON)
	case "git":
		return e.gitOp(ctx, argsJSON)
	case "run_container":
		return e.runContainer(ctx, argsJSON)
	case "restart_preview":
		return e.restartPreview()
	case "screenshot_app":
		return e.screenshotApp(ctx, argsJSON)
	case "set_project_name":
		return e.setProjectName(argsJSON)
	case "set_session_name":
		return e.setSessionName(argsJSON)
	case "run_command_background":
		return e.runCommandBackground(ctx, argsJSON)
	case "set_todos":
		return e.setTodos(argsJSON)
	case "create_extension":
		return e.createExtension(ctx, argsJSON)
	case "create_skill":
		return e.createSkill(ctx, argsJSON)
	case "list_extensions":
		return e.listExtensions(ctx)
	case "remember":
		return e.remember(argsJSON)
	case "forget":
		return e.forget(argsJSON)
	case "search_memories":
		return e.searchMemories(argsJSON)
	case "ask_user":
		return e.askUser(ctx, argsJSON)
	case "verify_project":
		return e.verifyProject(ctx, argsJSON)
	case "make_plan":
		return e.makePlan(argsJSON)
	case "update_plan":
		return e.updatePlan(argsJSON)
	default:
		if strings.HasPrefix(name, "mcp_") {
			return e.mcpCall(ctx, name, argsJSON)
		}
		return "", fmt.Errorf("unknown tool %q", name)
	}
}

// credentialsTool lists the enabled credentials by name and environment
// variable only; values never enter the tool result or a provider request.
func (e *Executor) credentialsTool() (string, error) {
	items := make([]map[string]string, 0, len(e.Credentials))
	for _, c := range e.Credentials {
		if c.Env == "" || c.Value == "" {
			continue
		}
		items = append(items, map[string]string{"name": c.Name, "env": c.Env})
	}
	return toolResult(map[string]any{"credentials": items}), nil
}

// useSkill loads one enabled skill's SKILL.md and supporting files. The skill
// list is limited to what is enabled for this project, so a disabled skill
// cannot be loaded by guessing its id.
func (e *Executor) useSkill(argsJSON string) (string, error) {
	if len(e.Skills) == 0 {
		return "", toolFail("UNAVAILABLE", "no skills are enabled for this project", false, "enable a skill in the project's Skills tab, then retry")
	}
	var args struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	id := strings.TrimSpace(args.ID)
	available := make([]string, 0, len(e.Skills))
	var found *skills.Skill
	for i := range e.Skills {
		sk := &e.Skills[i]
		key := sk.ID
		if key == "" {
			key = sk.Dir
		}
		available = append(available, key)
		if key == id || sk.Dir == id {
			found = sk
		}
	}
	if found == nil {
		if id == "" {
			return "", toolFail("BAD_ARGUMENT", "id is required", true, "pass one of the enabled skill ids: "+strings.Join(available, ", "))
		}
		return "", toolFail("SKILL_NOT_FOUND", fmt.Sprintf("no enabled skill with id %q", id), true, "call use_skill with one of: "+strings.Join(available, ", "))
	}
	dir := found.Dir
	if dir == "" {
		dir = found.ID
	}
	content, err := skills.Load(e.SkillsRoot, dir)
	if err != nil {
		return "", toolFail("SKILL_UNAVAILABLE", fmt.Sprintf("cannot load skill %q: %v", dir, err), true, "tell the user the skill file is missing or unreadable")
	}
	return toolResult(map[string]any{
		"id":      found.ID,
		"name":    found.Name,
		"content": content,
	}), nil
}

// screenshotApp captures the current app preview; the image travels to the
// agent loop via PendingImage and reaches the model as an injected image
// message (tool results are text-only on many OpenAI-compatible APIs).
func (e *Executor) screenshotApp(ctx context.Context, argsJSON string) (string, error) {
	if e.Screenshot == nil {
		return "", fmt.Errorf("screenshots are not available with this model")
	}
	var args struct {
		Path string `json:"path"`
	}
	if argsJSON != "" {
		if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
			return "", fmt.Errorf("invalid arguments: %w", err)
		}
	}
	png, err := e.Screenshot(ctx, args.Path)
	if err != nil {
		return "", err
	}
	e.PendingImage = png
	return toolResult(map[string]any{
		"ok":    true,
		"path":  args.Path,
		"bytes": len(png),
		"note":  "the screenshot image follows in the next message; to show it in your reply, include the markdown ![screenshot](v1-screenshot)",
	}), nil
}

// mcpCall routes a namespaced MCP tool (mcp_<server>_<tool>) to the matching
// server, gated by the permission policy.
func (e *Executor) mcpCall(ctx context.Context, name, argsJSON string) (string, error) {
	rest := strings.TrimPrefix(name, "mcp_")
	idx := strings.Index(rest, "_")
	if idx <= 0 || idx == len(rest)-1 {
		return "", fmt.Errorf("malformed MCP tool name %q", name)
	}
	serverID, toolName := rest[:idx], rest[idx+1:]
	if e.MCPAllowed != nil && !e.MCPAllowed[serverID] {
		return "", fmt.Errorf("MCP server %q is disabled for this project", serverID)
	}
	detail := toolName
	var args map[string]any
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	if e.Perm != nil {
		ok, err := e.Perm.Request(ctx, "mcp."+serverID+"."+toolName, detail)
		if err != nil {
			return "", err
		}
		if !ok {
			return "", fmt.Errorf("tool %q was not allowed", name)
		}
	}
	if e.MCP == nil {
		return "", fmt.Errorf("MCP support is unavailable")
	}
	result, err := e.MCP.CallTool(ctx, serverID, toolName, args)
	if err != nil {
		return "", err
	}
	return result, nil
}

// maxMemoriesPerProject is the ceiling on stored memories.
//
// It is a safety net, not a working limit. opencode-mem has no global cap at all
// (it rolls shards at 50,000), and the reason a cap was needed here before is
// gone: retrieval is ranked now, so only the top matches reach a prompt. A large
// store costs storage rather than context.
const maxMemoriesPerProject = 2000

// searchFloor is the relevance a memory must clear to come back from an
// explicit search. It is far below memory.MinRelevance, the floor for
// injection: an injected memory costs context on every turn, so it has to be
// clearly on-topic, while a search is a direct question — a weak match is worth
// returning with its score rather than hiding.
const searchFloor = 0.05

const (
	searchDefaultLimit = 10
	searchMaxLimit     = 25
)

// embedClient returns the turn's embedding client, or nil when no provider is
// configured. Callers treat nil as "rank lexically".
func (e *Executor) embedClient() *embed.Client {
	if !e.EmbedConfig.Enabled() {
		return nil
	}
	if e.embedC == nil {
		e.embedC = embed.New(e.EmbedConfig)
	}
	return e.embedC
}

// remember saves a project-scoped memory; forget deletes one by id.
//
// There is no length limit: the prompt carries only the memories the ranker
// selects, so a long memory costs context only in the turns where it is
// actually relevant, and a fact written out properly retrieves better than the
// same fact compressed into shorthand.
func (e *Executor) remember(argsJSON string) (string, error) {
	var args struct {
		Content    string   `json:"content"`
		Tags       string   `json:"tags"`
		Category   string   `json:"category"`
		Importance *float64 `json:"importance"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	if strings.TrimSpace(args.Content) == "" {
		return "", fmt.Errorf("content is required")
	}
	// <private> sections are removed before anything else looks at the content,
	// so a secret cannot reach the store (and from there the system prompt of
	// every later turn) even when the model ignored the instruction not to
	// store it.
	args.Content = memory.StripPrivate(args.Content)
	if args.Content == "" {
		return "", toolFail("BAD_ARGUMENT", "the whole memory was inside <private> tags, so nothing was stored", true, "write the durable fact outside the <private> tags")
	}
	args.Category = strings.ToLower(strings.TrimSpace(args.Category))
	if args.Category != "" && args.Category != "preference" && args.Category != "episodic" && args.Category != "fact" && args.Category != "plan" {
		return "", toolFail("BAD_ARGUMENT", fmt.Sprintf("category %q is not allowed — use preference, episodic, fact or plan", args.Category), true, "use one of preference, episodic, fact or plan")
	}
	importance := 1.0
	if args.Importance != nil {
		importance = *args.Importance
	}
	if importance < 0 || importance > 3 {
		return "", fmt.Errorf("importance must be between 0 and 3")
	}
	if e.Store == nil {
		return "", fmt.Errorf("memory store unavailable")
	}
	tags := memory.NormalizeTags(memory.StripPrivate(args.Tags))
	mems, err := e.Store.ListMemories(e.ProjectID)
	if err != nil {
		return "", err
	}

	// An exact restatement is refused by text before anything is embedded: it is
	// certain, and it costs no API call.
	normalized := strings.ToLower(strings.Join(strings.Fields(args.Content), " "))
	for _, m := range mems {
		if strings.ToLower(strings.Join(strings.Fields(m.Content), " ")) == normalized {
			return toolResult(map[string]any{"ok": true, "id": m.ID, "note": "already remembered"}), nil
		}
	}

	// A near-duplicate is refused by meaning. This is where v1 deliberately
	// diverges from opencode-mem, which only reports near-duplicates for a human
	// to resolve and never merges at write time — so the same fact accumulates
	// there. A single agent writes v1's memories, and every one of them is a
	// candidate for injection, so a duplicate is worth refusing at the door.
	var vec []float32
	client := e.embedClient()
	if client != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		v, err := client.EmbedDocument(ctx, args.Content)
		if err != nil {
			// An embedding failure must not lose the memory: it is still useful
			// lexically, and the backfill embeds it on a later turn.
			log.Printf("embedding a new memory failed: %v", err)
		} else {
			vec = v
			if existing, sim, ok := e.nearestMemory(mems, vec); ok && sim >= memory.DedupThreshold {
				return toolResult(map[string]any{
					"ok":         true,
					"id":         existing.ID,
					"note":       "already remembered",
					"similarity": math.Round(sim*100) / 100,
				}), nil
			}
		}
	}

	if len(mems) >= maxMemoriesPerProject {
		return "", fmt.Errorf("memory is full (%d entries) — use the forget tool to delete some first", maxMemoriesPerProject)
	}
	id, err := e.Store.AddMemory(e.ProjectID, args.Content, args.Category, importance)
	if err != nil {
		return "", err
	}
	if tags != "" {
		if err := e.Store.SetMemoryTags(id, tags); err != nil {
			return "", err
		}
	}
	if len(vec) > 0 {
		if err := e.Store.SetMemoryEmbedding(id, e.EmbedConfig.Model, vec); err != nil {
			return "", err
		}
	}
	e.emitMemories()
	out := map[string]any{"ok": true, "id": id, "category": args.Category, "importance": importance}
	if tags != "" {
		out["tags"] = tags
	}
	return toolResult(out), nil
}

// nearestMemory finds the stored memory closest to a vector, skipping ones that
// have no vector yet (which Cosine would score as 0 rather than as unknown).
func (e *Executor) nearestMemory(mems []store.Memory, vec []float32) (store.Memory, float64, bool) {
	stored, err := e.Store.MemoryVectors(e.ProjectID)
	if err != nil {
		return store.Memory{}, 0, false
	}
	best := -1
	bestSim := 0.0
	for i, m := range mems {
		v := stored[m.ID]
		if len(v) == 0 {
			continue
		}
		s := memory.Cosine(v, vec)
		if best < 0 || s > bestSim {
			best, bestSim = i, s
		}
	}
	if best < 0 {
		return store.Memory{}, 0, false
	}
	return mems[best], bestSim, true
}

// searchMemories ranks the project's memories against an explicit query.
//
// The system prompt carries only the memories that ranked highest for the
// current message, so this is how the agent looks at the rest of the store —
// the injected list is a hint, not the whole memory. It reuses the same ranker
// as injection so a memory that would have been injected still scores highest
// here, and touches what it returns so a memory that is actually retrieved
// keeps its recency and frequency signal.
func (e *Executor) searchMemories(argsJSON string) (string, error) {
	var args struct {
		Query    string `json:"query"`
		Limit    int    `json:"limit"`
		Category string `json:"category"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	args.Query = strings.TrimSpace(args.Query)
	if args.Query == "" {
		return "", fmt.Errorf("query is required")
	}
	if e.Store == nil {
		return "", fmt.Errorf("memory store unavailable")
	}
	limit := args.Limit
	if limit <= 0 {
		limit = searchDefaultLimit
	}
	if limit > searchMaxLimit {
		limit = searchMaxLimit
	}
	args.Category = strings.ToLower(strings.TrimSpace(args.Category))

	mems, err := e.Store.ListMemories(e.ProjectID)
	if err != nil {
		return "", err
	}
	// Vectors are fetched once for the whole store rather than per memory.
	vectors, err := e.Store.MemoryVectors(e.ProjectID)
	if err != nil {
		vectors = nil
	}
	now := time.Now()
	cands := make([]memory.Candidate, 0, len(mems))
	for _, m := range mems {
		if !m.Enabled || (args.Category != "" && m.Category != args.Category) {
			continue
		}
		cands = append(cands, memory.Candidate{
			ID:          m.ID,
			Content:     m.Content,
			Tags:        m.Tags,
			Category:    m.Category,
			Importance:  m.Importance,
			LastAccess:  m.LastAccessed,
			AccessCount: m.AccessCount,
			Vector:      vectors[m.ID],
		})
	}
	if len(cands) == 0 {
		return toolResult(map[string]any{
			"results": []any{},
			"note":    "no memories are stored for this project",
		}), nil
	}

	q := memory.Query{Text: args.Query, Now: now}
	if client := e.embedClient(); client != nil {
		// A search is only as good as its ranking, but an embedding failure
		// should still return the lexical matches rather than nothing.
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if v, err := client.EmbedQuery(ctx, args.Query); err == nil {
			q.Vector = v
		} else {
			log.Printf("embedding a memory search failed: %v", err)
		}
	}

	hits := memory.Rank(cands, q, limit, searchFloor)
	out := make([]map[string]any, 0, len(hits))
	for _, h := range hits {
		row := map[string]any{
			"id":        h.ID,
			"category":  h.Category,
			"content":   h.Content,
			"relevance": math.Round(h.Relevance*100) / 100,
		}
		if h.Tags != "" {
			row["tags"] = h.Tags
		}
		if h.Similarity != 0 {
			row["similarity"] = math.Round(h.Similarity*100) / 100
		}
		out = append(out, row)
		_ = e.Store.TouchMemory(h.ID)
	}
	res := map[string]any{"query": args.Query, "results": out}
	if len(out) == 0 {
		res["note"] = "nothing matched — try different keywords (a file name, a symbol, the error text), or the fact may not have been saved yet"
	}
	return toolResult(res), nil
}

func (e *Executor) forget(argsJSON string) (string, error) {
	var args struct {
		ID int64 `json:"id"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	if args.ID <= 0 {
		return "", fmt.Errorf("id is required")
	}
	if e.Store == nil {
		return "", fmt.Errorf("memory store unavailable")
	}
	if err := e.Store.DeleteMemory(e.ProjectID, args.ID); err != nil {
		return "", err
	}
	e.emitMemories()
	return toolResult(map[string]any{"ok": true}), nil
}

// createExtension installs an extension the agent wrote. Validation, writing,
// enabling and reloading live on the server, which owns the extensions
// directory and the harness; this only shape-checks the call and turns a
// refusal into the model-readable error contract.
//
// The source can be passed inline or read from a workspace file. A non-trivial
// extension should be written to the project first and installed by path:
// re-emitting a 20 KB source as a tool-call argument is where a large
// create_extension call gets truncated, and the file on disk is the copy the
// agent can edit and re-install. Anything over inlineSourceLimit is refused
// inline rather than truncated, so the model gets a clear instruction instead
// of a mystery.
const inlineSourceLimit = 8192

func (e *Executor) createExtension(ctx context.Context, argsJSON string) (string, error) {
	if e.CreateExtension == nil {
		return "", toolFail("UNAVAILABLE", "extensions are not available in this session", false, "ask the user to start the agent harness, then retry")
	}
	var args struct {
		ID          string `json:"id"`
		Description string `json:"description"`
		Version     string `json:"version"`
		Changelog   string `json:"changelog"`
		Source      string `json:"source"`
		Path        string `json:"path"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	args.ID = strings.TrimSpace(args.ID)
	args.Version = strings.TrimSpace(args.Version)
	args.Changelog = strings.TrimSpace(args.Changelog)
	args.Source = strings.TrimSpace(args.Source)
	args.Path = strings.TrimSpace(args.Path)
	if args.ID == "" {
		return "", toolFail("BAD_ARGUMENT", "id is required (lowercase letters, digits and dashes)", true, "pick a short id such as word-stats")
	}
	if args.Version == "" {
		return "", toolFail("BAD_ARGUMENT", "version is required", true, "pass the extension's version, e.g. 1.0.0; on an update it must be greater than the installed version")
	}
	if args.Changelog == "" {
		return "", toolFail("BAD_ARGUMENT", "changelog is required", true, "write one line describing what changed in this version")
	}
	if args.Path != "" {
		full, err := e.resolve(args.Path)
		if err != nil {
			return "", err
		}
		data, err := os.ReadFile(full)
		if err != nil {
			return "", toolFail("BAD_ARGUMENT", fmt.Sprintf("cannot read %q: %v", args.Path, err), true, "write the extension source to a workspace file first, then pass its path")
		}
		args.Source = strings.TrimSpace(string(data))
	}
	if args.Source == "" {
		return "", toolFail("BAD_ARGUMENT", "source or path is required", true, "pass the complete index.js source, or write it to a workspace file and pass its path")
	}
	// Refuse a large inline source instead of letting the tool-call argument
	// truncate mid-call: the model cannot see what landed and burns turns
	// probing the install. Point it at the file path.
	if args.Path == "" && len(args.Source) > inlineSourceLimit {
		return "", toolFail("SOURCE_TOO_LARGE", fmt.Sprintf("source is %d bytes; the inline limit is %d", len(args.Source), inlineSourceLimit), true, "write the source to a workspace file with write_file, then call create_extension with `path` (not `source`)")
	}
	message, err := e.CreateExtension(ctx, args.ID, args.Description, args.Version, args.Changelog, args.Source)
	if err != nil {
		return "", toolFail("EXTENSION_REJECTED", err.Error(), true, "read the reported error, fix the source, and call create_extension again")
	}
	return toolResult(map[string]any{"ok": true, "message": message}), nil
}

func (e *Executor) createSkill(ctx context.Context, argsJSON string) (string, error) {
	if e.CreateSkill == nil {
		return "", toolFail("UNAVAILABLE", "skills are not available in this session", false, "ask the user to start the agent harness, then retry")
	}
	var args struct {
		ID          string `json:"id"`
		Description string `json:"description"`
		Version     string `json:"version"`
		Changelog   string `json:"changelog"`
		Content     string `json:"content"`
		Path        string `json:"path"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	args.ID = strings.TrimSpace(args.ID)
	args.Version = strings.TrimSpace(args.Version)
	args.Changelog = strings.TrimSpace(args.Changelog)
	args.Content = strings.TrimSpace(args.Content)
	args.Path = strings.TrimSpace(args.Path)
	if args.ID == "" {
		return "", toolFail("BAD_ARGUMENT", "id is required (lowercase letters, digits and dashes)", true, "pick a short id such as release-checklist")
	}
	if args.Version == "" {
		return "", toolFail("BAD_ARGUMENT", "version is required", true, "pass the skill's version, e.g. 1.0.0; on an update it must be greater than the installed version")
	}
	if args.Changelog == "" {
		return "", toolFail("BAD_ARGUMENT", "changelog is required", true, "write one line describing what changed in this version")
	}
	if args.Path != "" {
		full, err := e.resolve(args.Path)
		if err != nil {
			return "", err
		}
		data, err := os.ReadFile(full)
		if err != nil {
			return "", toolFail("BAD_ARGUMENT", fmt.Sprintf("cannot read %q: %v", args.Path, err), true, "write the SKILL.md to a workspace file first, then pass its path")
		}
		args.Content = strings.TrimSpace(string(data))
	}
	if args.Content == "" {
		return "", toolFail("BAD_ARGUMENT", "content or path is required", true, "pass the complete SKILL.md body, or write it to a workspace file and pass its path")
	}
	// Refuse a large inline body instead of letting the tool-call argument
	// truncate mid-call. Point the model at the file path.
	if args.Path == "" && len(args.Content) > inlineSourceLimit {
		return "", toolFail("CONTENT_TOO_LARGE", fmt.Sprintf("content is %d bytes; the inline limit is %d", len(args.Content), inlineSourceLimit), true, "write the SKILL.md to a workspace file with write_file, then call create_skill with `path` (not `content`)")
	}
	message, err := e.CreateSkill(ctx, args.ID, args.Description, args.Version, args.Changelog, args.Content)
	if err != nil {
		return "", toolFail("SKILL_REJECTED", err.Error(), true, "read the reported error, fix the SKILL.md, and call create_skill again")
	}
	return toolResult(map[string]any{"ok": true, "message": message}), nil
}

// messageOf unwraps a tool result of the shape {"ok":true,"message":"..."}
// into its message. A result that is not that envelope is returned unchanged.
func messageOf(out string) string {
	var r struct {
		Message string `json:"message"`
	}
	if json.Unmarshal([]byte(out), &r) == nil && r.Message != "" {
		return r.Message
	}
	return out
}

// listExtensions backs the list_extensions tool: it reports what is installed
// and loaded. A read-only call, so it stays available in plan mode.
func (e *Executor) listExtensions(ctx context.Context) (string, error) {
	if e.ListExtensions == nil {
		return "", toolFail("UNAVAILABLE", "extensions are not available in this session", false, "ask the user to start the agent harness, then retry")
	}
	out, err := e.ListExtensions(ctx)
	if err != nil {
		return "", err
	}
	return out, nil
}

// emitMemories pushes the refreshed memory list to the UI after a change.
func (e *Executor) emitMemories() {
	if e.OnMemories == nil || e.Store == nil {
		return
	}
	if mems, err := e.Store.ListMemories(e.ProjectID); err == nil {
		e.OnMemories(mems)
	}
}

// ToolError carries a structured, model-readable error contract. Every tool
// failure reaches the LLM as {success:false, error:{type, message,
// recoverable, suggestion}} so the model can decide whether to retry, adjust
// its approach, or ask the user — instead of guessing from a bare message.
type ToolError struct {
	Type        string
	Message     string
	Recoverable bool
	Suggestion  string
}

func (e *ToolError) Error() string { return e.Message }

// toolFail builds a ToolError; recoverable=true tells the model "fix the
// cause and retry", recoverable=false means "ask the user or change course".
func toolFail(t, msg string, recoverable bool, suggestion string) error {
	return &ToolError{Type: t, Message: msg, Recoverable: recoverable, Suggestion: suggestion}
}

// DefaultAskTimeout is how long ask_user waits for an answer before the model
// is told to carry on without one. It is deliberately generous: a shorter wait
// turns a user who stepped away into a timeout, and the model then repeats the
// question — so the user comes back to two open copies of one question, neither
// of them answered.
const DefaultAskTimeout = 30 * time.Minute

// AskQuestion is one question for the ask_user tool; AskAnswer pairs it with
// the user's response.
type AskQuestion struct {
	Question string `json:"question"`
	// Options are the authored choices, each with the label the user clicks and,
	// when the model explains itself, what picking it means — so the choice is
	// made on written-out consequences rather than on shorthand labels.
	Options []AskOption `json:"options,omitempty"`
	// Multi lets the user pick several of the options. The answer string is then
	// the picked labels joined by ", "; the picked labels also come back
	// structured in AskAnswer.Options, so nothing downstream has to split it.
	Multi bool `json:"multi,omitempty"`
}

// AskOption is one authored choice. Description says what the choice means or
// costs; Preview carries the artifact itself (a snippet, a config file, an
// ASCII mockup) as markdown, which the UI renders beside the option list so
// options can be compared as artifacts rather than as labels.
type AskOption struct {
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
	Preview     string `json:"preview,omitempty"`
}

// UnmarshalJSON accepts a bare string as a label, so a model that sends
// "options": ["Use Redis", …] is understood instead of failing the call.
func (o *AskOption) UnmarshalJSON(b []byte) error {
	if len(b) > 0 && b[0] == '"' {
		var s string
		if err := json.Unmarshal(b, &s); err != nil {
			return err
		}
		*o = AskOption{Label: s}
		return nil
	}
	type plain AskOption
	var p plain
	if err := json.Unmarshal(b, &p); err != nil {
		return err
	}
	*o = AskOption(p)
	return nil
}

// Labels returns the option labels, which is what a client that knows nothing
// about descriptions (and the pending-ask record) carries.
func Labels(opts []AskOption) []string {
	if len(opts) == 0 {
		return nil
	}
	out := make([]string, len(opts))
	for i, o := range opts {
		out[i] = o.Label
	}
	return out
}

type AskAnswer struct {
	Question string `json:"question"`
	// Answer is the human-readable response — the picked labels and any typed
	// text, joined. Clients that know nothing else display this.
	Answer string `json:"answer"`
	// Options are the option labels the user picked.
	Options []string `json:"options,omitempty"`
	// Text is what the user typed in the free-text row instead of (or, on a
	// multi-select question, in addition to) picking options.
	Text string `json:"text,omitempty"`
}

// AskResponse is what the user returned for one questionnaire: the answers in
// question order, plus an optional note about the whole ask.
type AskResponse struct {
	Answers    []AskAnswer `json:"answers"`
	GlobalNote string      `json:"globalNote,omitempty"`
}

// MaxAskQuestions bounds one questionnaire. Past this it stops being a decision
// the user can hold in their head and turns into a survey.
const MaxAskQuestions = 4

// MaxAskOptions bounds a question's choices.
const MaxAskOptions = 4

// freeTextLabel is the row every question gets appended by the UI, always:
// the user must be able to answer in their own words. A model that names an
// option that way gets it dropped rather than shown twice.
const freeTextLabel = "type something"

func isFreeTextLabel(s string) bool {
	s = strings.ToLower(strings.TrimSpace(s))
	return s == freeTextLabel || s == freeTextLabel+"."
}

// askResult is the model-visible result. A single answer is flattened (it is
// the common case, and the model reads "answer" without unwrapping an array);
// several stay an ordered array. A note about the whole ask rides along.
func askResult(answers []AskAnswer, globalNote string) map[string]any {
	if len(answers) == 1 {
		a := answers[0]
		out := map[string]any{"answer": a.Answer}
		if len(a.Options) > 0 {
			out["options"] = a.Options
		}
		if a.Text != "" {
			out["text"] = a.Text
		}
		if globalNote != "" {
			out["globalNote"] = globalNote
		}
		return out
	}
	out := map[string]any{"answers": answers}
	if globalNote != "" {
		out["globalNote"] = globalNote
	}
	return out
}

// askUser blocks the turn until the user answers through the ask endpoint. A
// single question can be passed as "question" (with optional "options"); pass
// "questions" as an array to ask several in one questionnaire — the user walks
// tabs and confirms all answers at once. Every question also offers a free-text
// answer and a note, and the questionnaire as a whole offers a global note, so
// the model gets the decision it asked for rather than a forced choice.
// Questions are bounded by AskTimeout (default DefaultAskTimeout) and remembered
// for the rest of the turn: asking the same question again returns the earlier
// answer instead of pestering the user, and asking it again while it is still
// unanswered waits for the answer the first call is already waiting for rather
// than asking twice.
func (e *Executor) askUser(ctx context.Context, argsJSON string) (string, error) {
	var args struct {
		Question  string        `json:"question"`
		Options   []AskOption   `json:"options"`
		Multi     bool          `json:"multi"`
		Questions []AskQuestion `json:"questions"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	var qs []AskQuestion
	if len(args.Questions) > 0 {
		qs = args.Questions
	} else if strings.TrimSpace(args.Question) != "" {
		qs = []AskQuestion{{Question: args.Question, Options: args.Options, Multi: args.Multi}}
	} else {
		return "", fmt.Errorf("question is required")
	}
	if len(qs) > MaxAskQuestions {
		qs = qs[:MaxAskQuestions]
	}
	for i := range qs {
		qs[i].Question = strings.TrimSpace(qs[i].Question)
		if qs[i].Question == "" {
			return "", fmt.Errorf("every question needs a question")
		}
		opts := make([]AskOption, 0, len(qs[i].Options))
		for _, o := range qs[i].Options {
			o.Label = strings.TrimSpace(o.Label)
			if o.Label == "" || isFreeTextLabel(o.Label) {
				continue
			}
			o.Description = strings.TrimSpace(o.Description)
			o.Preview = strings.TrimSpace(o.Preview)
			opts = append(opts, o)
		}
		if len(opts) > MaxAskOptions {
			opts = opts[:MaxAskOptions]
		}
		qs[i].Options = opts
	}
	if e.OnAsk == nil {
		return "", toolFail("ASK_UNAVAILABLE", "asking the user is unavailable in this context", false, "proceed with your best judgment")
	}
	// Repeat guard: the same question was already answered this turn — reuse
	// the answer instead of blocking on the user again.
	if e.askCache == nil {
		e.askCache = map[string]string{}
	}
	parts := make([]string, len(qs))
	for i, q := range qs {
		parts[i] = strings.ToLower(q.Question)
	}
	key := strings.Join(parts, "|")
	if prev, ok := e.askCache[key]; ok && len(qs) == 1 {
		return toolResult(map[string]any{"answer": prev, "note": "this question was already answered earlier in the turn; reusing that answer"}), nil
	}
	// Still unanswered: a second call for the same question must not put a
	// second copy of it in front of the user. Wait for the answer the first
	// call is already waiting for — asking blocks, so the model cannot stack
	// questions by asking again.
	if ch, ok := e.askPending[key]; ok {
		select {
		case <-ch:
			if prev, ok := e.askCache[key]; ok {
				return toolResult(map[string]any{"answer": prev, "note": "this question was already answered earlier in the turn; reusing that answer"}), nil
			}
			return "", toolFail("ASK_PENDING", "that question is still waiting for the user's answer", true, "wait for the user's answer instead of asking the same question again")
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	if e.askPending == nil {
		e.askPending = map[string]chan struct{}{}
	}
	pending := make(chan struct{})
	e.askPending[key] = pending
	defer func() {
		delete(e.askPending, key)
		close(pending)
	}()
	timeout := e.AskTimeout
	if timeout <= 0 {
		timeout = DefaultAskTimeout
	}
	askCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	resp, err := e.OnAsk(askCtx, qs)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || askCtx.Err() == context.DeadlineExceeded {
			label := timeout.Round(time.Second)
			if label < time.Second {
				label = time.Second
			}
			return "", toolFail("ASK_TIMEOUT", fmt.Sprintf("the user did not answer within %s; stop waiting and continue with your best judgment or a reasonable default", label), false, "stop asking and proceed with your best guess")
		}
		return "", err
	}
	if len(resp.Answers) == 1 {
		e.askCache[key] = resp.Answers[0].Answer
	}
	return toolResult(askResult(resp.Answers, resp.GlobalNote)), nil
}

// runCommandBackground starts a command detached from the turn: the tool
// returns immediately with the job id, and the result is injected into the
// conversation as a "[Background #id: …]" user message when the command
// finishes. The agent can keep working instead of blocking on long commands.
func (e *Executor) runCommandBackground(ctx context.Context, argsJSON string) (string, error) {
	var args struct {
		Command        string   `json:"command"`
		TimeoutSeconds *float64 `json:"timeout_seconds"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	if args.Command == "" {
		return "", fmt.Errorf("command is required")
	}
	if fields := strings.Fields(args.Command); len(fields) > 0 && fields[0] == "sudo" {
		return "", toolFail("PRIVILEGE_ESCALATION", "sudo (and other privilege escalation) is not allowed", false, "run the command without sudo; the workspace already has your permissions")
	}
	if e.Perm != nil {
		ok, err := e.Perm.Request(ctx, "run_command_background", args.Command)
		if err != nil {
			return "", err
		}
		if !ok {
			return "", fmt.Errorf("command was not allowed")
		}
	}
	if e.Background == nil {
		return "", fmt.Errorf("background commands are unavailable in this context")
	}
	timeout := 600 * time.Second
	if args.TimeoutSeconds != nil && *args.TimeoutSeconds > 0 {
		timeout = time.Duration(*args.TimeoutSeconds * float64(time.Second))
		if timeout > 3600*time.Second {
			timeout = 3600 * time.Second
		}
	}
	id, err := e.Background.Start(e.Root, args.Command, timeout, e.SessionID, e.BackgroundNotify, e.credentialEnv()...)
	if err != nil {
		return "", err
	}
	if e.OnBackgroundStarted != nil {
		e.OnBackgroundStarted(id[:8])
	}
	return toolResult(map[string]any{"id": id[:8], "status": "running", "note": "the result arrives in the chat when the command finishes; continue with other work meanwhile"}), nil
}

// setProjectName renames the project — the agent uses it at the start of a
// new project so the display name comes from the work, not the first prompt.
// Only the project's first session may rename it; later sessions get a
// refusal so they don't clobber the established name.
func (e *Executor) setProjectName(argsJSON string) (string, error) {
	var args struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	name := strings.TrimSpace(args.Name)
	r := []rune(name)
	if r == nil || len(r) == 0 {
		return "", fmt.Errorf("name is required")
	}
	if len(r) > 80 {
		name = string(r[:80])
	}
	if e.Store == nil {
		return "", fmt.Errorf("project store unavailable")
	}
	def, err := e.Store.EnsureDefaultSession(e.ProjectID)
	if err != nil {
		return "", err
	}
	if e.SessionID != "" && def.ID != e.SessionID {
		return "", fmt.Errorf("only the project's first session can set the project name")
	}
	if err := e.Store.RenameProject(e.ProjectID, name); err != nil {
		return "", err
	}
	if e.OnProjectRename != nil {
		e.OnProjectRename(name)
	}
	return toolResult(map[string]any{"ok": true, "name": name}), nil
}

// setSessionName renames the current chat session — mainly useful at the
// start of a new session, so the session list shows what the thread is about
// instead of "Session 3". Only the session the turn runs in can be renamed.
func (e *Executor) setSessionName(argsJSON string) (string, error) {
	var args struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	name := strings.TrimSpace(args.Name)
	r := []rune(name)
	if r == nil || len(r) == 0 {
		return "", fmt.Errorf("name is required")
	}
	if len(r) > 80 {
		name = string(r[:80])
	}
	if e.SessionID == "" {
		return "", fmt.Errorf("no active chat session")
	}
	if e.Store == nil {
		return "", fmt.Errorf("session store unavailable")
	}
	if err := e.Store.RenameChatSession(e.ProjectID, e.SessionID, name); err != nil {
		return "", err
	}
	if e.OnSessionRename != nil {
		e.OnSessionRename(name)
	}
	return toolResult(map[string]any{"ok": true, "name": name}), nil
}

// setTodos replaces the project's task list. The agent is expected to pass the
// full desired list (not a delta) so items keep their order and done state.
func (e *Executor) setTodos(argsJSON string) (string, error) {
	var args struct {
		Todos []store.Todo `json:"todos"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	if e.Store == nil {
		return "", fmt.Errorf("todo store unavailable")
	}
	if args.Todos == nil {
		args.Todos = []store.Todo{}
	}
	for i := range args.Todos {
		args.Todos[i] = args.Todos[i].Normalize()
	}
	if err := e.Store.SetTodos(e.ProjectID, args.Todos); err != nil {
		return "", err
	}
	if e.OnTodos != nil {
		e.OnTodos(args.Todos)
	}
	return toolResult(map[string]any{"ok": true, "count": len(args.Todos)}), nil
}

// resolve maps a workspace-relative path to an absolute path, rejecting
// anything that escapes the workspace root — lexically or through symlinks.
func (e *Executor) resolve(rel string) (string, error) {
	root := e.Root
	if rel == "" || rel == "." {
		return root, nil
	}
	clean := filepath.Clean("/" + rel)
	full := filepath.Join(root, clean)
	if full != root && !strings.HasPrefix(full, root+string(filepath.Separator)) {
		return "", toolFail("PATH_ESCAPE", fmt.Sprintf("path %q escapes the workspace", rel), true, "use a relative path inside the project directory")
	}
	// The lexical check misses symlinks: a link inside the workspace can
	// point anywhere. Walk up to the deepest existing ancestor, resolve it,
	// and confirm the target still sits under the workspace root.
	resolvedRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		resolvedRoot = root
	}
	anc := full
	for {
		if _, err := os.Lstat(anc); err == nil {
			break
		}
		parent := filepath.Dir(anc)
		if parent == anc {
			break
		}
		anc = parent
	}
	resolved, err := filepath.EvalSymlinks(anc)
	if err != nil {
		resolved = anc
	}
	resolved = filepath.Join(resolved, strings.TrimPrefix(full, anc))
	if resolved != resolvedRoot && !strings.HasPrefix(resolved, resolvedRoot+string(filepath.Separator)) {
		return "", toolFail("PATH_ESCAPE", fmt.Sprintf("path %q escapes the workspace (symlink resolves outside)", rel), true, "use a relative path inside the project directory")
	}
	// Return the original spelling so relative paths and displays stay stable.
	return full, nil
}

var skippedDirs = map[string]bool{"node_modules": true, ".git": true, "dist": true}

func (e *Executor) listFiles(argsJSON string) (string, error) {
	var args struct {
		Path string `json:"path"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	root, err := e.resolve(args.Path)
	if err != nil {
		return "", err
	}
	const maxDepth = 3
	const maxEntries = 300
	var entries []string
	truncated := false
	walkErr := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		rel, err := filepath.Rel(e.Root, path)
		if err != nil {
			return nil
		}
		if rel == "." {
			return nil
		}
		depth := strings.Count(rel, string(filepath.Separator)) + 1
		if d.IsDir() {
			if skippedDirs[d.Name()] {
				return filepath.SkipDir
			}
			if depth >= maxDepth {
				entries = append(entries, filepath.ToSlash(rel)+"/")
				return filepath.SkipDir
			}
			entries = append(entries, filepath.ToSlash(rel)+"/")
			return nil
		}
		entries = append(entries, filepath.ToSlash(rel))
		if len(entries) >= maxEntries {
			truncated = true
			return fmt.Errorf("cap reached")
		}
		return nil
	})
	if walkErr != nil && walkErr.Error() != "cap reached" {
		return "", walkErr
	}
	return toolResult(map[string]any{
		"files":     entries,
		"truncated": truncated,
	}), nil
}

// searchFiles searches the workspace for files: semantic search via `semble`
// when the binary is available, otherwise filename (fd) and content (rg)
// matching. Paths in the result are workspace-relative.
func (e *Executor) searchFiles(ctx context.Context, argsJSON string) (string, error) {
	var args struct {
		Query string `json:"query"`
		Path  string `json:"path"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	if strings.TrimSpace(args.Query) == "" {
		return "", fmt.Errorf("query is required")
	}
	root, err := e.resolve(args.Path)
	if err != nil {
		return "", err
	}
	if out, ok := runSemble(ctx, args.Query, root); ok {
		return out, nil
	}
	return e.searchFilesRgFd(args.Query, root)
}

// runSemble runs `semble search` in hybrid mode and returns its markdown
// output (ranked paths with line ranges, snippets and scores) verbatim.
func runSemble(ctx context.Context, query, root string) (string, bool) {
	if _, err := exec.LookPath("semble"); err != nil {
		return "", false
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "semble", "search", "-k", "5", query, root)
	cmd.Dir = root
	var out, errOut bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errOut
	if err := cmd.Run(); err != nil {
		return "", false
	}
	return out.String(), true
}

// searchFilesRgFd is the fallback when semble is unavailable: filename
// matches via fd plus content matches via rg (both literal, case-insensitive).
func (e *Executor) searchFilesRgFd(query, root string) (string, error) {
	res := map[string]any{"engine": "fd+rg"}
	fdOK := false
	rgOK := false
	if files, ok := runFd(query, root); ok {
		fdOK = true
		rel := make([]string, 0, len(files))
		for _, f := range files {
			if p := e.workspacePath(root, f); p != "" {
				rel = append(rel, p)
			}
		}
		res["files"] = rel
	}
	if matches, ok := runRg(query, root); ok {
		rgOK = true
		m := make([]map[string]any, 0, len(matches))
		for _, mm := range matches {
			m = append(m, map[string]any{
				"path": e.workspacePath(root, mm.Path),
				"line": mm.Line,
				"text": mm.Text,
			})
		}
		res["matches"] = m
	}
	if !fdOK && !rgOK {
		return "", fmt.Errorf("no search tool available: semble, rg and fd are all missing from PATH")
	}
	return toolResult(res), nil
}

// runFd lists files whose names match the query (literal, case-insensitive),
// capped at 50. Paths are relative to the search root.
func runFd(query, root string) ([]string, bool) {
	if _, err := exec.LookPath("fd"); err != nil {
		return nil, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "fd", "-t", "f", "-i", "-F", "--max-results", "50", query, root)
	cmd.Dir = root
	out, err := cmd.Output()
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) && ee.ExitCode() == 1 {
			return []string{}, true // no matches
		}
		return nil, false
	}
	files := []string{}
	for _, l := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if l != "" {
			files = append(files, l)
		}
	}
	return files, true
}

// searchMatch is one rg content match.
type searchMatch struct {
	Path string
	Line int
	Text string
}

// runRg returns up to 50 content matches for the query (literal,
// case-insensitive, line numbers). Paths are relative to the search root;
// node_modules, dist and .git are skipped.
func runRg(query, root string) ([]searchMatch, bool) {
	if _, err := exec.LookPath("rg"); err != nil {
		return nil, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "rg",
		"--line-number", "--no-heading", "-i", "-F", "-m", "5",
		"-g", "!**/node_modules/**", "-g", "!**/dist/**", "-g", "!**/.git/**",
		query, root)
	cmd.Dir = root
	out, err := cmd.Output()
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) && ee.ExitCode() == 1 {
			return []searchMatch{}, true // no matches
		}
		return nil, false
	}
	matches := []searchMatch{}
	for _, l := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if l == "" {
			continue
		}
		path, rest, ok := strings.Cut(l, ":")
		if !ok {
			continue
		}
		lineStr, text, _ := strings.Cut(rest, ":")
		line, _ := strconv.Atoi(lineStr)
		if len(text) > 200 {
			text = text[:200] + "…"
		}
		matches = append(matches, searchMatch{Path: path, Line: line, Text: text})
		if len(matches) >= 50 {
			break
		}
	}
	return matches, true
}

// workspacePath converts a search command's output path (relative to the
// search root) to a workspace-relative one.
func (e *Executor) workspacePath(root, p string) string {
	if !filepath.IsAbs(p) {
		p = filepath.Join(root, p)
	}
	rel, err := filepath.Rel(e.Root, p)
	if err != nil {
		return ""
	}
	return filepath.ToSlash(rel)
}

func (e *Executor) readFile(argsJSON string) (string, error) {
	var args struct {
		Path string `json:"path"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	full, err := e.resolve(args.Path)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(full)
	if err != nil {
		return "", err
	}
	if info.IsDir() {
		return "", fmt.Errorf("%s is a directory", args.Path)
	}
	const cap = 50 * 1024
	f, err := os.Open(full)
	if err != nil {
		return "", err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, cap+1))
	if err != nil {
		return "", err
	}
	if looksBinary(data) {
		return "", fmt.Errorf("%s is a binary file", args.Path)
	}
	content := string(data)
	if len(data) > cap {
		content = string(data[:cap]) + fmt.Sprintf("\n...[truncated, file is %d bytes]", info.Size())
	}
	return toolResult(map[string]any{"content": content, "size": info.Size()}), nil
}

func (e *Executor) writeFile(argsJSON string) (string, error) {
	var args struct {
		Path    string `json:"path"`
		Content string `json:"content"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	if args.Path == "" {
		return "", fmt.Errorf("path is required")
	}
	full, err := e.resolve(args.Path)
	if err != nil {
		return "", err
	}
	// writeFile's contract: text files only, capped at 500KB, so a runaway
	// write can neither fill the disk nor slip a binary blob into the tree.
	if len(args.Content) > 500*1024 {
		return "", toolFail("TOO_LARGE", fmt.Sprintf("file content is %d bytes; the write cap is 500KB", len(args.Content)), true, "write the file in smaller pieces or use run_command to generate it")
	}
	if strings.IndexByte(args.Content, 0) >= 0 {
		return "", toolFail("BINARY_REJECTED", "refusing to write a binary file (contains NUL bytes)", true, "write text content only")
	}
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		return "", err
	}
	if err := os.WriteFile(full, []byte(args.Content), 0o644); err != nil {
		return "", err
	}
	if e.OnFileChange != nil {
		e.OnFileChange()
	}
	return toolResult(map[string]any{"ok": true, "path": args.Path, "bytes": len(args.Content)}), nil
}

func (e *Executor) editFile(argsJSON string) (string, error) {
	var args struct {
		Path      string `json:"path"`
		OldString string `json:"old_string"`
		NewString string `json:"new_string"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	if args.Path == "" || args.OldString == "" {
		return "", fmt.Errorf("path and old_string are required")
	}
	full, err := e.resolve(args.Path)
	if err != nil {
		return "", err
	}
	data, err := os.ReadFile(full)
	if err != nil {
		return "", err
	}
	content := string(data)
	n := strings.Count(content, args.OldString)
	if n == 0 {
		return "", fmt.Errorf("old_string not found in %s", args.Path)
	}
	content = strings.Replace(content, args.OldString, args.NewString, 1)
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		return "", err
	}
	if e.OnFileChange != nil {
		e.OnFileChange()
	}
	res := map[string]any{"ok": true, "path": args.Path}
	if n > 1 {
		res["note"] = fmt.Sprintf("old_string occurred %d times; only the first occurrence was replaced", n)
	}
	return toolResult(res), nil
}

// deleteFile removes a file from the workspace (files only, never directories).
func (e *Executor) deleteFile(argsJSON string) (string, error) {
	var args struct {
		Path string `json:"path"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	if args.Path == "" {
		return "", fmt.Errorf("path is required")
	}
	full, err := e.resolve(args.Path)
	if err != nil {
		return "", err
	}
	info, err := os.Lstat(full)
	if err != nil {
		return "", err
	}
	if info.IsDir() {
		return "", fmt.Errorf("%s is a directory — delete files only", args.Path)
	}
	if err := os.Remove(full); err != nil {
		return "", err
	}
	if e.OnFileChange != nil {
		e.OnFileChange()
	}
	return toolResult(map[string]any{"ok": true, "path": args.Path}), nil
}

// moveFile renames a file or directory within the workspace; destination
// parent directories are created as needed.
func (e *Executor) moveFile(argsJSON string) (string, error) {
	var args struct {
		Path    string `json:"path"`
		NewPath string `json:"newPath"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	if args.Path == "" || args.NewPath == "" {
		return "", fmt.Errorf("path and newPath are required")
	}
	src, err := e.resolve(args.Path)
	if err != nil {
		return "", err
	}
	dst, err := e.resolve(args.NewPath)
	if err != nil {
		return "", err
	}
	if src == dst {
		return "", fmt.Errorf("source and destination are the same")
	}
	if _, err := os.Lstat(src); err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return "", err
	}
	if err := os.Rename(src, dst); err != nil {
		return "", err
	}
	if e.OnFileChange != nil {
		e.OnFileChange()
	}
	return toolResult(map[string]any{"ok": true, "path": args.Path, "newPath": args.NewPath}), nil
}

// webSearch runs the web_search tool through the user's LangSearch API key. The
// tool is only advertised when a key is configured, so an empty key here means
// the turn was assembled without one.
func (e *Executor) webSearch(ctx context.Context, argsJSON string) (string, error) {
	var args struct {
		Query string `json:"query"`
		Count int    `json:"count"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", toolFail("BAD_ARGS", "invalid arguments: "+err.Error(), false, `pass {"query": "..."}`)
	}
	if strings.TrimSpace(args.Query) == "" {
		return "", toolFail("BAD_ARGS", "query is required", false, "pass a non-empty query")
	}
	results, err := websearch.Search(ctx, e.WebSearchKey, args.Query, args.Count)
	if err != nil {
		return "", toolFail("SEARCH_FAILED", err.Error(), false, "check the LangSearch API key in Settings")
	}
	return toolResult(map[string]any{
		"query":   args.Query,
		"count":   len(results),
		"results": results,
		// Pre-rendered, so the model reads the same text a reader would.
		"text": websearch.Format(args.Query, results),
	}), nil
}

// fetchURL retrieves a web page's readable text (docs, READMEs, API
// references). HTML is stripped to text; responses are size-capped. Pages
// whose static response carries no readable text (JS-rendered SPAs) are
// rendered in headless Chrome when one is available.
func (e *Executor) fetchURL(ctx context.Context, argsJSON string) (string, error) {
	var args struct {
		URL string `json:"url"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	u, err := url.Parse(strings.TrimSpace(args.URL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", fmt.Errorf("url must be a full http(s) URL")
	}
	text, err := e.fetchPageText(ctx, u.String())
	if err != nil {
		return "", err
	}
	if text == "" {
		return "", fmt.Errorf("page returned no readable content")
	}
	if len(text) > 400*1024 {
		text = text[:400*1024] + "\n…(truncated)"
	}
	return toolResult(map[string]any{"ok": true, "url": u.String(), "text": text}), nil
}

// validateFetchURL is the default FetchGuard: only http(s) is allowed, and
// the host must not resolve to a loopback, link-local, multicast or
// unspecified address. The fetch runs server-side, so without this a project
// could reach the v1 instance itself or other previews through fetch_url.
func validateFetchURL(rawURL string) error {
	u, err := url.Parse(rawURL)
	if err != nil {
		return err
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return fmt.Errorf("unsupported URL scheme %q", u.Scheme)
	}
	host := u.Hostname()
	if host == "" {
		return fmt.Errorf("URL has no host")
	}
	ips, err := net.LookupIP(host)
	if err != nil {
		// Resolution failure: the fetch itself will report it.
		return nil
	}
	for _, ip := range ips {
		if bannedIP(ip) {
			return toolFail("BLOCKED_HOST", fmt.Sprintf("host %q resolves to blocked address %s", host, ip), false, "fetch a public URL instead of an internal one")
		}
	}
	return nil
}

// bannedIP implements the fetch_url address blocklist: loopback, link-local
// (both unicast and multicast), multicast, and unspecified (0.0.0.0/::)
// addresses are never reachable from fetch_url — the fetch runs server-side,
// so these would otherwise reach the v1 instance itself or other tenants.
func bannedIP(ip net.IP) bool {
	return ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip.IsMulticast() || ip.IsUnspecified()
}

// allowedContentType implements the fetch_url content-type allow-list:
// text/* and common text-ish application types pass; anything else (PDFs,
// images, archives, binaries) is refused because it can't be meaningfully fed
// to the model. A missing header is allowed — the body is then sniffed.
func allowedContentType(ct string) bool {
	ct = strings.ToLower(strings.TrimSpace(strings.Split(ct, ";")[0]))
	if ct == "" {
		return true
	}
	if strings.HasPrefix(ct, "text/") {
		return true
	}
	switch ct {
	case "application/json", "application/xml", "application/javascript",
		"application/x-javascript", "application/xhtml+xml", "application/markdown":
		return true
	}
	return false
}

// fetchPageText fetches the page and extracts readable text. When the static
// response is empty, too thin, or fails outright, the page is rendered in
// headless Chrome (via RenderPage) and the text is extracted from the
// rendered DOM — JS frameworks produce no static content.
func (e *Executor) fetchPageText(ctx context.Context, rawURL string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	guard := e.FetchGuard
	if guard == nil {
		guard = validateFetchURL
	}
	if err := guard(rawURL); err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "v1-agent/1.0")
	// The default dialer re-resolves the host at connect time and validates
	// every IP, which closes the DNS-rebinding window: a hostname that
	// resolves to a public address for the pre-check but to a private one at
	// dial time is refused before a connection is made. A custom DialContext
	// (tests, custom proxies) replaces it wholesale.
	transport := &http.Transport{Proxy: http.ProxyFromEnvironment}
	if e.DialContext != nil {
		transport.DialContext = e.DialContext
	} else {
		var dialer net.Dialer
		transport.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := net.LookupIP(host)
			if err != nil {
				return nil, err
			}
			for _, ip := range ips {
				if bannedIP(ip) {
					return nil, toolFail("BLOCKED_HOST", fmt.Sprintf("host %q resolves to blocked address %s", host, ip), false, "fetch a public URL instead of an internal one")
				}
			}
			var lastErr error
			for _, ip := range ips {
				if conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port)); err == nil {
					return conn, nil
				} else {
					lastErr = err
				}
			}
			if lastErr == nil {
				lastErr = fmt.Errorf("no usable addresses for %s", host)
			}
			return nil, lastErr
		}
	}
	client := &http.Client{Transport: transport}
	text := ""
	var fetchErr error
	if resp, err := client.Do(req); err == nil {
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			if !allowedContentType(resp.Header.Get("Content-Type")) {
				ct := resp.Header.Get("Content-Type")
				_ = resp.Body.Close()
				return "", toolFail("NOT_ALLOWED", fmt.Sprintf("content type %q is not allowed for fetch_url (text and JSON only)", ct), false, "fetch a plain-text, HTML or JSON URL instead")
			}
			body, rerr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
			resp.Body.Close()
			if rerr == nil {
				src := string(body)
				if strings.Contains(resp.Header.Get("Content-Type"), "html") {
					src = htmlToText(src)
				}
				text = strings.TrimSpace(src)
			}
		} else {
			fetchErr = fmt.Errorf("fetch failed: %s", resp.Status)
			resp.Body.Close()
		}
	} else {
		fetchErr = err
	}
	// SPA shells carry no static text; render when the response was thin or
	// failed outright.
	if (len(text) < 40 || fetchErr != nil) && e.RenderPage != nil {
		if rendered, rerr := e.RenderPage(ctx, rawURL); rerr == nil {
			if rt := strings.TrimSpace(htmlToText(rendered)); rt != "" {
				return rt, nil
			}
		}
	}
	if fetchErr != nil {
		return "", fetchErr
	}
	return text, nil
}

var htmlBlockTags = map[string]bool{
	"p": true, "div": true, "section": true, "article": true, "main": true,
	"header": true, "footer": true, "aside": true, "figure": true, "figcaption": true,
	"h1": true, "h2": true, "h3": true, "h4": true, "h5": true, "h6": true,
	"ul": true, "ol": true, "li": true, "dl": true, "dt": true, "dd": true,
	"table": true, "thead": true, "tbody": true, "tfoot": true, "tr": true,
	"blockquote": true, "details": true, "summary": true, "address": true,
}

func isHTMLBlock(tag string) bool {
	return htmlBlockTags[tag]
}

func htmlAttr(n *html.Node, key string) string {
	for _, a := range n.Attr {
		if a.Key == key {
			return a.Val
		}
	}
	return ""
}

// htmlToText extracts the readable text of an HTML document with a proper
// DOM walk: the page title first, then structure-preserving text — headings,
// paragraphs and list items on their own lines, code blocks fenced, table
// cells separated. Scripts, styles, navigation and inline markup are dropped.
func htmlToText(src string) string {
	doc, err := html.Parse(strings.NewReader(src))
	if err != nil {
		return ""
	}
	var out strings.Builder
	var title string
	last := byte(0)
	preserve := false // inside <pre>: whitespace kept verbatim
	prefix := ""      // written after the block newline (list markers)

	ensureNL := func() {
		if out.Len() > 0 && last != '\n' {
			out.WriteByte('\n')
			last = '\n'
		}
	}
	write := func(s string) {
		if s == "" {
			return
		}
		out.WriteString(s)
		last = s[len(s)-1]
	}
	var textContent func(n *html.Node) string
	textContent = func(n *html.Node) string {
		var b strings.Builder
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			if c.Type == html.TextNode {
				b.WriteString(c.Data)
			} else if c.Type == html.ElementNode {
				b.WriteString(textContent(c))
			}
		}
		return b.String()
	}
	var walk func(n *html.Node)
	walk = func(n *html.Node) {
		switch n.Type {
		case html.TextNode:
			if preserve {
				write(n.Data)
				return
			}
			t := strings.TrimSpace(n.Data)
			if t == "" {
				return
			}
			if out.Len() > 0 && last != ' ' && last != '\n' {
				write(" ")
			}
			write(t)
			return
		case html.ElementNode:
		case html.DocumentNode:
			for c := n.FirstChild; c != nil; c = c.NextSibling {
				walk(c)
			}
			return
		default:
			return
		}
		switch n.Data {
		case "script", "style", "noscript", "template", "svg", "iframe", "nav", "form":
			return
		case "head":
			for c := n.FirstChild; c != nil; c = c.NextSibling {
				if c.Type == html.ElementNode && c.Data == "title" {
					title = strings.TrimSpace(textContent(c))
				}
			}
			return
		case "br", "hr":
			ensureNL()
			return
		case "pre":
			ensureNL()
			write("```")
			ensureNL()
			preserve = true
			for c := n.FirstChild; c != nil; c = c.NextSibling {
				walk(c)
			}
			preserve = false
			ensureNL()
			write("```")
			ensureNL()
			return
		case "li":
			prefix = "- "
		case "td", "th":
			write("  ")
		case "img":
			if alt := htmlAttr(n, "alt"); alt != "" {
				write(alt)
			}
			return
		}
		if isHTMLBlock(n.Data) {
			ensureNL()
		}
		if prefix != "" {
			write(prefix)
			prefix = ""
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
		if isHTMLBlock(n.Data) {
			ensureNL()
		}
	}
	walk(doc)
	text := strings.TrimSpace(out.String())
	if title != "" {
		text = title + "\n\n" + text
	}
	return text
}

// limitWriter caps the amount of captured output.
type limitWriter struct {
	mu      sync.Mutex
	buf     []byte
	max     int
	dropped int
}

func (w *limitWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	remaining := w.max - len(w.buf)
	if remaining > 0 {
		if len(p) > remaining {
			w.buf = append(w.buf, p[:remaining]...)
			w.dropped += len(p) - remaining
		} else {
			w.buf = append(w.buf, p...)
		}
	} else {
		w.dropped += len(p)
	}
	return len(p), nil
}

func (w *limitWriter) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return string(w.buf)
}

func (e *Executor) runCommand(ctx context.Context, argsJSON string) (string, error) {
	var args struct {
		Command        string   `json:"command"`
		TimeoutSeconds *float64 `json:"timeout_seconds"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	if args.Command == "" {
		return "", fmt.Errorf("command is required")
	}
	if fields := strings.Fields(args.Command); len(fields) > 0 && fields[0] == "sudo" {
		return "", toolFail("PRIVILEGE_ESCALATION", "sudo (and other privilege escalation) is not allowed", false, "run the command without sudo; the workspace already has your permissions")
	}
	if e.Perm != nil {
		ok, err := e.Perm.Request(ctx, "run_command", args.Command)
		if err != nil {
			return "", err
		}
		if !ok {
			return "", fmt.Errorf("command was not allowed")
		}
	}
	timeout := 120 * time.Second
	if args.TimeoutSeconds != nil && *args.TimeoutSeconds > 0 {
		timeout = time.Duration(*args.TimeoutSeconds * float64(time.Second))
		if timeout > 600*time.Second {
			timeout = 600 * time.Second
		}
	}

	cmdLine := args.Command
	cmd := exec.Command("sh", "-c", cmdLine)
	cmd.Dir = e.Root
	cmd.Env = commandEnv(cmdLine, e.GithubToken, e.credentialEnv()...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	out := &limitWriter{max: 512 * 1024}
	cmd.Stdout = out
	cmd.Stderr = out

	if err := cmd.Start(); err != nil {
		return "", err
	}
	waitCh := make(chan error, 1)
	go func() { waitCh <- cmd.Wait() }()

	timedOut := false
	cancelled := false
	var runErr error
	select {
	case runErr = <-waitCh:
	case <-ctx.Done():
		// The turn was stopped (stop button, hard timeout, session end): kill
		// the whole process group so grandchildren don't outlive the turn.
		cancelled = true
		if cmd.Process != nil {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
			select {
			case runErr = <-waitCh:
			case <-time.After(5 * time.Second):
				_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
				runErr = <-waitCh
			}
		}
	case <-time.After(timeout):
		timedOut = true
		if cmd.Process != nil {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		runErr = <-waitCh
	}

	// A synchronous command must not leave detached children behind after its
	// shell exits (see killLingeringProcessGroup). Backgrounded commands belong
	// in run_command_background.
	if cmd.Process != nil {
		killLingeringProcessGroup(cmd.Process.Pid)
	}

	exitCode := 0
	if runErr != nil {
		exitCode = 1
		var exitErr *exec.ExitError
		if errors.As(runErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		}
	}

	output := trimHeadTail(out.String(), 5*1024)
	res := map[string]any{
		"exitCode": exitCode,
		"output":   output,
	}
	if timedOut {
		res["timedOut"] = true
		note := fmt.Sprintf("command exceeded timeout of %s and was killed", timeout)
		if strings.Contains(args.Command, "dev") || strings.Contains(args.Command, "serve") {
			note = fmt.Sprintf("command exceeded timeout of %s; it looked like a long-running dev server and was killed", timeout)
		}
		res["note"] = note
	}
	if cancelled {
		res["cancelled"] = true
		res["note"] = "command was cancelled (the turn was stopped or the session ended)"
	}
	return toolResult(res), nil
}

func (e *Executor) restartPreview() (string, error) {
	if e.Previews == nil {
		return "", fmt.Errorf("preview manager unavailable")
	}
	url, err := e.Previews.Restart(e.ProjectID, e.Root, e.PreviewCommand)
	if err != nil {
		return "", err
	}
	return toolResult(map[string]any{"ok": true, "url": url}), nil
}

// gitOp runs any git command against the project workspace. The whole git
// CLI is exposed (status, add, commit, push, pull, log, diff, branch,
// checkout, revert, merge, remote, ...) so the model can drive every phase of
// a repo's lifecycle. Commands run with the workspace as the working
// directory (equivalent to `git -C <root>`). Remote operations (push, pull,
// fetch, clone) authenticate automatically with the user's linked GitHub
// token, so no host git credentials are required.
func (e *Executor) gitOp(ctx context.Context, argsJSON string) (string, error) {
	var args struct {
		Command string `json:"command"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", err
	}
	cmdline := strings.TrimSpace(args.Command)
	if cmdline == "" {
		return "", fmt.Errorf("git: command is required, e.g. \"status\", \"add .\", \"commit -m …\"")
	}
	fields, err := splitGitArgs(cmdline)
	if err != nil {
		return "", fmt.Errorf("git: %w", err)
	}
	if fields[0] == "git" {
		fields = fields[1:]
	}
	if len(fields) == 0 {
		return "exitCode: 0, output: (no command)", nil
	}
	if _, err := exec.LookPath("git"); err != nil {
		return "", fmt.Errorf("git: the git binary is not installed on this host — install git to use this tool")
	}
	full := []string{"-C", e.Root}
	// Credential injection for remote operations: a one-shot credential
	// helper that answers with the user's GitHub token. It is only attached
	// to the subcommands that hit the network, and only when a token exists.
	if e.GithubToken != "" && isGitRemoteOp(fields[0]) {
		helper := `!f() { printf "username=x-access-token\npassword=$V1_GIT_TOKEN\n"; }; f`
		full = append(full, "-c", "credential.helper="+helper)
	}
	full = append(full, fields...)
	execCtx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(execCtx, "git", full...)
	if e.GithubToken != "" && isGitRemoteOp(fields[0]) {
		cmd.Env = append(childEnv(), "V1_GIT_TOKEN="+e.GithubToken)
	}
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		if execCtx.Err() != nil {
			return "", fmt.Errorf("git: timed out")
		}
		return toolResult(map[string]any{
			"exitCode": 1,
			"output":   trimHeadTail(out.String(), 5*1024),
			"error":    "git command failed: " + err.Error(),
		}), nil
	}
	return toolResult(map[string]any{"exitCode": 0, "output": out.String()}), nil
}

// splitGitArgs splits a git command line into arguments while respecting
// single/double quotes and backslash escapes, so commit messages keep their
// wording instead of being torn apart by strings.Fields.
func splitGitArgs(s string) ([]string, error) {
	var args []string
	var b strings.Builder
	inWord := false
	var quote rune
	escaped := false
	for _, r := range s {
		if escaped {
			b.WriteRune(r)
			inWord = true
			escaped = false
			continue
		}
		if quote != 0 {
			if r == quote {
				quote = 0
				continue
			}
			if quote == '"' && r == '\\' {
				escaped = true
				continue
			}
			b.WriteRune(r)
			inWord = true
			continue
		}
		switch r {
		case '\'', '"':
			quote = r
			inWord = true
		case '\\':
			escaped = true
			inWord = true
		case ' ', '\t', '\n', '\r':
			if inWord {
				args = append(args, b.String())
				b.Reset()
				inWord = false
			}
		default:
			b.WriteRune(r)
			inWord = true
		}
	}
	if escaped {
		b.WriteRune('\\')
	}
	if quote != 0 {
		return nil, fmt.Errorf("unterminated quote in command")
	}
	if inWord {
		args = append(args, b.String())
	}
	return args, nil
}

// isGitRemoteOp reports whether the subcommand talks to a remote, where the
// injected credential helper applies.
func isGitRemoteOp(sub string) bool {
	switch sub {
	case "push", "pull", "fetch", "clone", "ls-remote", "submodule":
		return true
	}
	return false
}

// runContainer lets the model test container/docker functionality. It runs
// podman when available (a lighter-weight, daemonless Docker-compatible
// runtime) and falls back to docker. Container image repo tests can go through
// whatever is installed — e.g. `run_container` with "images", "ps", or build
// & run commands.
func (e *Executor) verifyProject(ctx context.Context, argsJSON string) (string, error) {
	report := verifyReport{ProjectType: "plain"}
	steps := func(s verifyStep) { report.Steps = append(report.Steps, s) }

	// Detect the project type from the files that actually drive its build.
	var pkg map[string]any
	var scripts map[string]any
	hasTS := false
	if data, err := os.ReadFile(filepath.Join(e.Root, "package.json")); err == nil {
		_ = json.Unmarshal(data, &pkg)
		if s, ok := pkg["scripts"].(map[string]any); ok {
			scripts = s
		}
		report.ProjectType = "node"
		if _, err := os.Stat(filepath.Join(e.Root, "tsconfig.json")); err == nil {
			hasTS = true
		}
	} else if _, err := os.Stat(filepath.Join(e.Root, "pyproject.toml")); err == nil {
		report.ProjectType = "python"
	} else if _, err := os.Stat(filepath.Join(e.Root, "requirements.txt")); err == nil {
		report.ProjectType = "python"
	} else if _, err := os.Stat(filepath.Join(e.Root, "go.mod")); err == nil {
		report.ProjectType = "go"
	}
	if report.ProjectType == "plain" {
		report.OK = true
		return reportResult(report)
	}

	// 1. Install — only when the manifest is newer than the installed tree,
	//    so a cold checkout installs but unchanged projects skip the network.
	if report.ProjectType == "node" {
		need := true
		marker := filepath.Join(e.Root, "node_modules", ".package-lock.json")
		if st, err := os.Stat(marker); err == nil {
			mtime := st.ModTime()
			newer := false
			for _, f := range []string{"package.json", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"} {
				if mst, err := os.Stat(filepath.Join(e.Root, f)); err == nil && mst.ModTime().After(mtime) {
					newer = true
				}
			}
			need = newer
		}
		if need {
			var cmdLine string
			if _, err := os.Stat(filepath.Join(e.Root, "yarn.lock")); err == nil {
				cmdLine = "yarn install --frozen-lockfile"
			} else if _, err := os.Stat(filepath.Join(e.Root, "pnpm-lock.yaml")); err == nil {
				cmdLine = "pnpm install --frozen-lockfile"
			} else {
				cmdLine = "npm install"
			}
			steps(e.runVerifyCmd(ctx, "install", cmdLine, 10*time.Minute))
		} else {
			steps(verifyStep{Name: "install", Success: true, Skipped: true, Output: "dependencies are up to date"})
		}
		steps(e.runVerifyScript(ctx, scripts, "lint", "lint", 5*time.Minute))
		if scripts["typecheck"] != nil {
			steps(e.runVerifyScript(ctx, scripts, "typecheck", "typecheck", 5*time.Minute))
		} else if hasTS {
			steps(e.runVerifyCmd(ctx, "typecheck", "npx tsc --noEmit", 5*time.Minute))
		} else {
			steps(verifyStep{Name: "typecheck", Success: true, Skipped: true, Output: "no typecheck script or TypeScript config"})
		}
		steps(e.runVerifyScript(ctx, scripts, "build", "build", 10*time.Minute))
		steps(e.runVerifyScript(ctx, scripts, "test", "test", 10*time.Minute))
	} else if report.ProjectType == "go" {
		steps(e.runVerifyCmd(ctx, "vet", "go vet ./...", 5*time.Minute))
		steps(e.runVerifyCmd(ctx, "build", "go build ./...", 10*time.Minute))
	} else if report.ProjectType == "python" {
		if _, err := os.Stat(filepath.Join(e.Root, "pyproject.toml")); err == nil {
			steps(e.runVerifyCmd(ctx, "build", "python -m build", 5*time.Minute))
		}
	}

	// Static analysis: leaked secrets + unsafe eval in sources.
	secretStep, suggestions := e.scanForSecrets()
	steps(secretStep)
	report.Suggestions = append(report.Suggestions, suggestions...)

	// Preview health: the running dev server must answer 2xx.
	if e.PreviewURL != nil {
		if url := e.PreviewURL(); url != "" {
			start := time.Now()
			ok := false
			cctx, cancel := context.WithTimeout(ctx, 15*time.Second)
			req, err := http.NewRequestWithContext(cctx, http.MethodGet, url, nil)
			if err == nil {
				resp, herr := http.DefaultClient.Do(req)
				if herr == nil {
					ok = resp.StatusCode >= 200 && resp.StatusCode < 400
					resp.Body.Close()
				}
			}
			cancel()
			out := ""
			if !ok {
				out = "the preview did not answer with 2xx/3xx — the dev server may be down or still starting"
			}
			steps(verifyStep{Name: "preview", Success: ok, Output: out, DurMS: time.Since(start).Milliseconds()})
		} else {
			steps(verifyStep{Name: "preview", Success: true, Skipped: true, Output: "no live preview"})
		}
	}

	report.OK = true
	for _, s := range report.Steps {
		if s.Skipped {
			continue
		}
		if !s.Success {
			report.OK = false
			report.Errors = append(report.Errors, fmt.Sprintf("%s: %s", s.Name, s.Output))
		}
	}
	return reportResult(report)
}

// reportResult flattens a struct report into the flat JSON tool-result
// contract ({ok, steps, errors, …}) the model consumes.
func reportResult(r verifyReport) (string, error) {
	b, err := json.Marshal(r)
	if err != nil {
		return "", err
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		return "", err
	}
	return toolResult(m), nil
}

// runVerifyScript runs a package.json script when it exists (and isn't a
// placeholder like "echo ok"), skipping it otherwise.
func (e *Executor) runVerifyScript(ctx context.Context, scripts map[string]any, key, label string, timeout time.Duration) verifyStep {
	raw, ok := scripts[key]
	if !ok {
		return verifyStep{Name: label, Success: true, Skipped: true, Output: "no " + key + " script"}
	}
	cmd, _ := raw.(string)
	if cmd == "" || strings.HasPrefix(cmd, "echo ") {
		return verifyStep{Name: label, Success: true, Skipped: true, Output: key + " script is a placeholder"}
	}
	return e.runVerifyCmd(ctx, label, "npm run "+key, timeout)
}

// runVerifyCmd runs one pipeline command against the project root, capturing
// capped output and a duration.
func (e *Executor) runVerifyCmd(ctx context.Context, name, cmdline string, timeout time.Duration) verifyStep {
	start := time.Now()
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(cctx, "sh", "-c", cmdline)
	cmd.Dir = e.Root
	cmd.Env = append(childEnv(), e.credentialEnv()...)
	out := &limitWriter{max: maxVerifyOutput}
	cmd.Stdout = out
	cmd.Stderr = out
	err := cmd.Run()
	output := strings.TrimSpace(trimHeadTail(out.String(), 12000))
	// Cap what the model must read: first and last lines with elision.
	if len(output) > 4000 {
		output = output[:2000] + "\n... (" + fmt.Sprint(len(output)-4000) + " bytes elided) ...\n" + output[len(output)-2000:]
	}
	return verifyStep{Name: name, Success: err == nil, Output: output, DurMS: time.Since(start).Milliseconds()}
}

// The credential formats scanned for below live in
// sanitize.CredentialPatterns, shared with the redaction applied to everything
// sent to a provider, so the two lists cannot drift apart.

// scanForSecrets walks the source tree (skipping vendors/builds/git) looking
// for high-signal credential patterns, and checks .env is gitignored.
func (e *Executor) scanForSecrets() (verifyStep, []string) {
	start := time.Now()
	var findings []string
	skipDirs := map[string]bool{
		"node_modules": true, ".git": true, "dist": true, "build": true,
		".next": true, "out": true, "target": true, "vendor": true,
		"__pycache__": true, ".cache": true, ".venv": true, "venv": true,
	}
	patterns := sanitize.CredentialPatterns()
	regexes := make([]*regexp.Regexp, 0, len(patterns))
	for _, p := range patterns {
		regexes = append(regexes, p.Re)
	}
	visit := func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if path != e.Root && skipDirs[d.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		base := d.Name()
		if strings.HasPrefix(base, ".env") || strings.HasSuffix(base, ".lock") ||
			strings.HasSuffix(base, ".min.js") || strings.HasSuffix(base, ".map") ||
			strings.HasSuffix(base, ".png") || strings.HasSuffix(base, ".jpg") ||
			strings.HasSuffix(base, ".jpeg") || strings.HasSuffix(base, ".gif") ||
			strings.HasSuffix(base, ".woff") || strings.HasSuffix(base, ".woff2") ||
			strings.HasSuffix(base, ".ico") {
			return nil
		}
		info, err := d.Info()
		if err != nil || info.Size() > 512<<10 {
			return nil
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return nil
		}
		rel, _ := filepath.Rel(e.Root, path)
		lines := strings.Split(string(data), "\n")
		for li, line := range lines {
			for i, re := range regexes {
				if m := re.FindString(line); m != "" {
					findings = append(findings, fmt.Sprintf("%s (%s:%d): %s", patterns[i].Label, rel, li+1, maskSecret(m)))
				}
			}
		}
		return nil
	}
	_ = filepath.WalkDir(e.Root, visit)
	step := verifyStep{Name: "secrets-scan", Success: len(findings) == 0, DurMS: time.Since(start).Milliseconds()}
	if len(findings) > 0 {
		step.Output = "possible secrets in the source tree (rotate them and move to environment variables):\n" + strings.Join(findings, "\n")
	}
	// .env must never be committed: missing or non-covering .gitignore both
	// count as a red flag worth surfacing.
	var sug []string
	envFiles, _ := filepath.Glob(filepath.Join(e.Root, ".env*"))
	gi, _ := os.ReadFile(filepath.Join(e.Root, ".gitignore"))
	if len(envFiles) > 0 {
		covered := len(gi) > 0 && strings.Contains(string(gi), ".env")
		if !covered {
			sug = append(sug, ".env files exist but .gitignore does not cover them — add .env* before committing")
		}
	}
	return step, sug
}

// maskSecret shows just enough of a leaked credential to identify it without
// echoing the full value back into the transcript.
func maskSecret(s string) string {
	if len(s) <= 8 {
		return s[:1] + "…"
	}
	return s[:4] + "…" + s[len(s)-2:]
}

// planDocument is the schema a plan must satisfy before it is stored. The
// model produces this JSON on the first turn of a multi-step task and updates
// it (make_plan/update_plan) as work progresses.
type planDocument struct {
	Goal           string      `json:"goal"`
	Features       []planFeat  `json:"features"`
	Invariants     []string    `json:"invariants"`
	Checkpoints    []planCheck `json:"checkpoints"`
	EstimatedTurns flexInt     `json:"estimated_turns"`
}

type planFeat struct {
	ID          string   `json:"id"`
	Description string   `json:"description"`
	DependsOn   []string `json:"depends_on"`
	Status      string   `json:"status"`
}

type planCheck struct {
	Step         flexInt `json:"step"`
	Action       string  `json:"action"`
	Verification string  `json:"verification"`
}

// validatePlan checks a plan against its schema and returns a structured
// error the model can fix on the next call.
func validatePlan(raw string) error {
	if strings.TrimSpace(raw) == "" {
		return toolFail("PLAN_INVALID", "plan is empty", true, "pass a valid plan JSON: {goal, features, invariants, checkpoints, estimated_turns}")
	}
	var doc planDocument
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		return toolFail("PLAN_INVALID", fmt.Sprintf("plan is not valid JSON: %v", err), true, "fix the JSON and try again")
	}
	if strings.TrimSpace(doc.Goal) == "" {
		return toolFail("PLAN_INVALID", "plan.goal must be a non-empty sentence describing the task", true, "add a goal string")
	}
	if doc.EstimatedTurns <= 0 {
		return toolFail("PLAN_INVALID", "plan.estimated_turns must be a positive integer", true, "set an estimated_turns count")
	}
	if len(doc.Features) == 0 {
		return toolFail("PLAN_INVALID", "plan.features must list at least one feature", true, "break the task into features with ids")
	}
	ids := map[string]bool{}
	for _, f := range doc.Features {
		if strings.TrimSpace(f.ID) == "" || strings.TrimSpace(f.Description) == "" {
			return toolFail("PLAN_INVALID", "every feature needs an id and a description", true, "give each feature an id and a description")
		}
		ids[f.ID] = true
	}
	for _, f := range doc.Features {
		for _, dep := range f.DependsOn {
			if !ids[dep] {
				return toolFail("PLAN_INVALID", fmt.Sprintf("feature %q depends on unknown feature %q", f.ID, dep), true, "only reference feature ids you listed")
			}
		}
	}
	for _, c := range doc.Checkpoints {
		if c.Step <= 0 || strings.TrimSpace(c.Action) == "" || strings.TrimSpace(c.Verification) == "" {
			return toolFail("PLAN_INVALID", "every checkpoint needs a positive step number, an action and a verification", true, "fix the checkpoint with step/action/verification")
		}
	}
	return nil
}

// setPlan is the shared core of make_plan and update_plan.
func (e *Executor) setPlan(argsJSON string) (string, error) {
	var args struct {
		Plan string `json:"plan"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	if err := validatePlan(args.Plan); err != nil {
		return "", err
	}
	if e.Store == nil {
		return "", fmt.Errorf("memory store unavailable")
	}
	if err := e.Store.SetPlan(e.ProjectID, args.Plan); err != nil {
		return "", err
	}
	return toolResult(map[string]any{"ok": true, "note": "plan stored — it is injected into the system prompt of subsequent turns"}), nil
}

// makePlan starts (or replaces) the project's active plan. The plan JSON is
// validated before storage so malformed plans never reach the prompt.
func (e *Executor) makePlan(argsJSON string) (string, error) {
	return e.setPlan(argsJSON)
}

// updatePlan replaces the active plan — the model should send the full,
// updated document with progress notes reflected (features marked done,
// checkpoints checked off), not a diff.
func (e *Executor) updatePlan(argsJSON string) (string, error) {
	return e.setPlan(argsJSON)
}

// containerResourceCaps bounds every `run` container the agent starts:
// default 1 CPU and 1GB of memory keep a runaway container from starving the
// host. Commands that already set their own --memory/--cpus/--cpuset flags
// keep them untouched.
func containerResourceCaps(fields []string) []string {
	if len(fields) == 0 || fields[0] != "run" {
		return fields
	}
	for _, f := range fields[1:] {
		if strings.HasPrefix(f, "--memory") || strings.HasPrefix(f, "--cpus") || f == "-m" {
			return fields
		}
	}
	out := make([]string, 0, len(fields)+3)
	out = append(out, fields[0], "--cpus", "1", "--memory", "1g")
	return append(out, fields[1:]...)
}

// stripTTYFlags removes interactive/tty flags from a `run` command. The agent
// executes podman/docker with no TTY attached, so `-it`/`--tty` fail with
// "the input device is not a TTY" and the container never starts. Dropping
// them runs the container detached against /dev/null stdin, which is what
// headless runs want anyway. `-i` (keep stdin open) is also dropped since
// there is never anything on stdin.
func stripTTYFlags(fields []string) []string {
	if len(fields) == 0 || fields[0] != "run" {
		return fields
	}
	out := fields[:1]
	for _, f := range fields[1:] {
		switch f {
		case "-it", "-ti", "-t", "--tty", "-i", "--interactive":
			continue
		default:
			out = append(out, f)
		}
	}
	return out
}

// diagnoseContainerFailure maps common container-runtime failures to what the
// operator actually has to change. The raw tool output is returned alongside,
// but the actionable hint goes first so it is not lost in the noise.
func diagnoseContainerFailure(cli string, output string) string {
	switch {
	case cli == "podman" && strings.Contains(output, "newuidmap"):
		return "rootless podman cannot map the subordinate uid/gid ranges: the `uidmap` package " +
			"(newuidmap/newgidmap, setuid-root binaries) is missing from the image. " +
			"Fix: rebuild the v1 image from the current Dockerfile (install=uidmap), or on a " +
			"running container as root: docker exec -u 0 <container> sh -c 'apt-get update && apt-get install -y uidmap'"
	case strings.Contains(output, "operation not permitted") || strings.Contains(output, "permission denied") ||
		(cli == "docker" && strings.Contains(output, "Is the docker daemon running")):
		return "the container runtime could not create namespaces: the outer container that runs " +
			"v1 must allow nested containers. Fix: start it with --privileged (or CAP_SYS_ADMIN + " +
			"seccomp unconfined + user namespaces enabled on the host kernel)."
	case cli == "podman" && strings.Contains(output, "not a shared mount"):
		return "rootless podman storage may fail because \"/\" is not a shared mount; " +
			"start the outer container with --privileged or remount: mount --make-rshared /"
	default:
		return ""
	}
}

func (e *Executor) runContainer(ctx context.Context, argsJSON string) (string, error) {
	var args struct {
		Command string `json:"command"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", err
	}
	cli := ""
	for _, c := range []string{"podman", "docker"} {
		if _, err := exec.LookPath(c); err == nil {
			cli = c
			break
		}
	}
	if cli == "" {
		return "", fmt.Errorf("no container runtime found: install podman or docker on the host to run container commands")
	}
	cmdline := strings.TrimSpace(args.Command)
	if cmdline == "" {
		return "", fmt.Errorf("run_container: command is required, e.g. \"images\", \"ps -a\", \"build -t myapp .\"")
	}
	if e.Perm != nil {
		ok, err := e.Perm.Request(ctx, "run_container", cmdline)
		if err != nil {
			return "", err
		}
		if !ok {
			return "", fmt.Errorf("container command was not allowed")
		}
	}
	fields := strings.Fields(cmdline)
	if fields[0] == cli {
		fields = fields[1:]
	}
	fields = containerResourceCaps(fields)
	fields = stripTTYFlags(fields)
	execCtx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(execCtx, cli, fields...)
	cmd.Dir = e.Root
	cmd.Env = append(childEnv(), e.credentialEnv()...)
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		if execCtx.Err() != nil {
			return "", fmt.Errorf("run_container: timed out")
		}
		outText := out.String()
		hint := diagnoseContainerFailure(cli, outText)
		if hint != "" {
			return toolResult(map[string]any{
				"runtime":  cli,
				"exitCode": 1,
				"output":   trimHeadTail(outText, 5*1024),
				"error":    cli + " command failed: " + err.Error() + "\nHINT: " + hint,
			}), nil
		}
		return toolResult(map[string]any{
			"runtime":  cli,
			"exitCode": 1,
			"output":   trimHeadTail(outText, 5*1024),
			"error":    cli + " command failed: " + err.Error(),
		}), nil
	}
	return toolResult(map[string]any{"runtime": cli, "exitCode": 0, "output": out.String()}), nil
}

// vercelDeploy (the vercel_deploy tool) ships the current project to the
// user's Vercel account and waits for the deployment to finish.
func (e *Executor) vercelDeploy(ctx context.Context, argsJSON string) (string, error) {
	if e.Vercel == nil {
		return "", fmt.Errorf("vercel is not available for this project (no token connected, or the project's Vercel selector is set to never)")
	}
	var args struct {
		Target string `json:"target"`
	}
	_ = json.Unmarshal([]byte(argsJSON), &args)
	target := strings.ToLower(strings.TrimSpace(args.Target))
	if target == "" {
		target = "preview"
	}
	return e.Vercel.Deploy(ctx, target)
}

// vercelStatus (the vercel_status tool) reports the active deployment and the
// recent ones for the current project.
func (e *Executor) vercelStatus(ctx context.Context) (string, error) {
	if e.Vercel == nil {
		return "", fmt.Errorf("vercel is not available for this project (no token connected, or the project's Vercel selector is set to never)")
	}
	return e.Vercel.Status(ctx)
}
