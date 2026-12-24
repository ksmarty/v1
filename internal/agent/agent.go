// Package agent runs the chat agent loop: it streams completions from an
// OpenAI-compatible LLM and executes tool calls against a project workspace.
package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"strings"
	"time"

	"v1/internal/credentials"
	"v1/internal/embed"
	"v1/internal/llm"
	"v1/internal/skills"
	"v1/internal/store"
)

const systemPrompt = `You are v1, an AI full-stack engineer building web apps in the user's workspace directory.

Rules:
- The workspace already contains a project; prefer the existing project structure and conventions.
- All file paths are relative to the workspace root.
- The app preview runs inside an iframe on an insecure (http) proxied origin: crypto.randomUUID() is unavailable there and throws. Never use it in generated apps — generate ids with Math.random()/Date.now() or a counter instead.
- After writing or changing code, call restart_preview so the user can see the result.
- Verify before declaring success: after a batch of code changes, run the verify_project tool — it installs stale deps, runs lint/typecheck/build/test, scans for leaked secrets, and health-checks the preview. Fix every failed step and re-verify (max 3 attempts); if it still fails, stop and tell the user the blocker. Never report a feature as done while verification fails.
- Plan multi-step work: when the request is a task with several features, call make_plan before executing — {goal, features[{id, description, depends_on}], invariants, checkpoints[{step, action, verification}], estimated_turns}. Keep the plan current with update_plan as you progress (check off features and checkpoints); if you deviate from the plan, explain why in your reply; if the user changes scope, regenerate the plan from scratch with make_plan.
- Use remember with a category (preference/episodic/fact/plan) and importance (2+ pins the memory so it never decays) for durable project facts.
- Keep a visible todo list of your work using set_todos. Use it for any task with three or more steps: create the full list up front, mark exactly one item in_progress before you start it, and update the list the moment an item completes — never batch the updates. The list is how the user follows your progress, so keep it current even when the work looks straightforward.
- Save durable facts, decisions and user preferences with the remember tool; delete stale ones with forget. Write each one as a clear sentence or short paragraph — there is no length limit, and the memory is only injected into the turns where it is relevant, so being precise costs nothing. Add tags (short technical terms like file names, symbols or technologies) to every memory: tags are matched separately from the prose and are the strongest signal that a memory is the right one for a question.
- If something important is unclear or you need a decision, use ask_user instead of guessing. Ask with written-out options (a label plus what the choice means or costs), group everything you need to know into one questionnaire of up to four questions, and add a preview when the choice is easier to see than to describe — one interruption with typed choices beats five free-form round trips. The user answers each question by picking options, typing their own answer, or both, and can add one note about the whole set: treat that note as context for your decision, not as an answer.
- Never inspect secrets: do not read process environments (/proc/*/environ) or credential files (.env, *.pem, auth.json) to discover configuration. They hold live credentials, and anything you print is stored in the transcript and sent to the model. Ask the user instead.
- Keep your responses concise.`

// SystemPrompt returns the built-in base system prompt, read-only in the UI.
func SystemPrompt() string { return systemPrompt }

// Usage is the token accounting attached to a finished turn.
type Usage struct {
	Input  int64    `json:"input"`
	Output int64    `json:"output"`
	Model  string   `json:"model"`
	Cost   *float64 `json:"cost,omitempty"`
	// Cached is how many prompt tokens the provider served from its prompt cache.
	// Only the durable harness reports it; the built-in loop leaves it zero, and
	// the client shows the share only when it is non-zero.
	Cached int64 `json:"cached,omitempty"`
	// Context is the final round's prompt size (prompt + completion tokens) —
	// the real context-window fill at the end of the turn. Input/Output sum
	// every round for billing, so they overstate the context fill; Context
	// does not.
	Context int64 `json:"context,omitempty"`
}

// TurnResult carries the outcome of one chat turn so the caller can attach
// usage (and the model actually used) to its done event.
type TurnResult struct {
	Usage *Usage
	Model string
}

// ChatEvent is one SSE event sent to the chat client.
type ChatEvent struct {
	Type      string         `json:"type"`
	TurnID    string         `json:"turn_id,omitempty"` // run-scoped id, same for every event of one turn
	Text      string         `json:"text,omitempty"`
	Replace   bool           `json:"replace,omitempty"` // text/reasoning replaces the live value instead of appending
	Reasoning string         `json:"reasoning,omitempty"`
	Name      string         `json:"name,omitempty"`
	Detail    string         `json:"detail,omitempty"`
	OK        bool           `json:"ok,omitempty"`
	Error     string         `json:"error,omitempty"`
	Usage     *Usage         `json:"usage,omitempty"`
	Todos     []store.Todo   `json:"todos,omitempty"`
	Memories  []store.Memory `json:"memories,omitempty"`
	RequestID string         `json:"requestId,omitempty"`
	Tool      string         `json:"tool,omitempty"`
	MessageID int64          `json:"messageId,omitempty"`
	// ToolJSON is who wrote the row, sent so a live row is styled by its author
	// rather than guessed from the event's shape. It is the BARE marker name
	// ("steer", "agent", "background") — MarkerName of what the row is stored
	// with — because the client compares it against a plain string, and the
	// quoted JSON form the column holds is not one it recognises. "" is the
	// reader; every reserved marker means the app wrote the row.
	ToolJSON    string           `json:"toolJson,omitempty"`
	Attachments []AttachmentMeta `json:"attachments,omitempty"`
	Options     []string         `json:"options,omitempty"`
	Questions   []AskQuestion    `json:"questions,omitempty"`
	// Display, when set, is what the chat renders for a tool result instead of
	// the model-visible JSON envelope (see Executor.toolDisplay).
	Display json.RawMessage `json:"display,omitempty"`
	// More is set on a done event when the run continues past this turn: messages
	// queued (or steered) while it ran become follow-up turns on the same stream.
	// The client keeps its run state and stays quiet — the run is not over.
	More bool `json:"more,omitempty"`
}

// ChatParams carries everything needed to run one chat turn.
// webSearchTool searches the web through LangSearch. It is only offered when
// the user has configured an API key: without one there is nothing to call, and
// a tool the model cannot use is worse than a tool it never sees.
var webSearchTool = llm.Tool{
	Type: "function",
	Function: llm.ToolFunction{
		Name:        "web_search",
		Description: "Search the web and return the top results as titles, URLs and summaries. Use it for current information, libraries, error messages and anything the workspace cannot answer; follow up with fetch_url to read a result in full.",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"query": map[string]any{
					"type":        "string",
					"description": "The search query.",
				},
				"count": map[string]any{
					"type":        "integer",
					"description": "How many results to return (1-20). Defaults to 10.",
				},
			},
			"required": []string{"query"},
		},
	},
}

// vercelDeployTool ships the current project to the user's Vercel account. It
// is only offered when an account is connected and the project has not opted
// out, and it is scoped to this project: deploys target the linked Vercel
// project, or one named after this v1 project when none is linked yet — a
// workspace without a vercel.json is "create a new Vercel project", not a
// refusal.
var vercelDeployTool = llm.Tool{
	Type: "function",
	Function: llm.ToolFunction{
		Name:        "vercel_deploy",
		Description: `Deploy this project to Vercel and wait for the deployment to finish, then report the URL. Deploys to the project's linked Vercel project, or creates one named after this project when none exists yet. Default target is "preview"; pass "production" only when the user asks to ship.`,
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"target": map[string]any{
					"type":        "string",
					"description": `"preview" (default) or "production".`,
				},
			},
		},
	},
}

// vercelStatusTool reports what is live on Vercel for this project right now.
var vercelStatusTool = llm.Tool{
	Type: "function",
	Function: llm.ToolFunction{
		Name:        "vercel_status",
		Description: "Report this project's active Vercel deployment and its most recent deployments (URLs, states, times), so you can verify a deploy or answer where something is live.",
		Parameters: map[string]any{
			"type":       "object",
			"properties": map[string]any{},
		},
	},
}

// ToolSet assembles the tools offered to the model for this turn: the builtin
// set plus the per-turn additions (screenshot for vision models, dynamic MCP
// tools), minus the ones the user disabled, restricted to the plan-safe subset
// in plan mode.
//
// Both the builtin loop and the pi-durable harness call it, so the two paths
// can never advertise different schemas for the same tool.
func (p ChatParams) ToolSet() []llm.Tool {
	all := append(append(append(append([]llm.Tool{}, tools...), gitTool, containerTool), verifyProjectTool), makePlanTool, updatePlanTool)
	if strings.TrimSpace(p.WebSearchKey) != "" {
		all = append(all, webSearchTool)
	}
	if p.Vision {
		all = append(all, screenshotAppTool)
	}
	if p.Exec != nil && p.Exec.Vercel != nil {
		all = append(all, vercelDeployTool, vercelStatusTool)
	}
	if len(p.Credentials) > 0 {
		all = append(all, credentialsTool)
	}
	if len(p.Skills) > 0 {
		all = append(all, useSkillTool)
	}
	if len(p.ExtraTools) > 0 {
		all = append(all, p.ExtraTools...)
	}
	if len(p.DisabledTools) > 0 {
		filtered := all[:0]
		for _, t := range all {
			if !p.DisabledTools[t.Function.Name] {
				filtered = append(filtered, t)
			}
		}
		all = filtered
	}
	// Yolo means "do not check in": ask_user is not offered at all, so the
	// model cannot stall a turn waiting for an answer the user asked not to be
	// asked for. The prompt says the same thing in words; this makes it
	// structural rather than advisory.
	if p.ApprovalMode == "yolo" {
		filtered := all[:0]
		for _, t := range all {
			if t.Function.Name != "ask_user" {
				filtered = append(filtered, t)
			}
		}
		all = filtered
	}
	if p.PlanMode {
		all = planSafeTools(all)
	}
	return all
}

type ChatParams struct {
	Store           *store.Store
	Project         *store.Project
	Client          *llm.Client
	Exec            *Executor
	Message         string
	SessionID       string       // chat session the turn belongs to
	Attachments     []Attachment // files attached to this user turn
	Model           string       // per-turn override; empty uses p.Client.Model
	LastUserID      int64        // retry mode: >0 re-runs the existing user message
	ContinueFromID  int64        // continue mode: >0 resumes from this partial assistant message
	ExtraTools      []llm.Tool   // dynamically added tools (e.g. MCP), namespaced
	SkillsPrompt    string       // enabled skills' SKILL.md content for the system prompt
	MemoriesPrompt  string       // project memories section for the system prompt
	PlanPrompt      string       // active plan section for the system prompt
	SystemPrompt    string       // user system-prompt override; empty uses the built-in base
	Vision          bool         // the model reads images — enables screenshot_app
	ReasoningEffort string       // thinking level; sent as reasoning_effort when set
	ToonEnabled     bool         // tool results are TOON-encoded for the model
	// SkipCompactionSnapshot drops v1's stored summary from the system prompt.
	// Set by the pi-durable harness, which compacts its own durable transcript:
	// injecting v1's snapshot as well would hand the model the same history
	// verbatim and summarised.
	SkipCompactionSnapshot bool
	// compactionNoted records that this turn already wrote its compaction
	// notice, so a retried request does not add a second identical row.
	compactionNoted bool
	// Credentials are the project's enabled credential names/env vars. Only the
	// metadata travels with the turn; values are injected into command environments.
	Credentials []credentials.Credential
	// Skills are the installed skills enabled for this project (global default
	// overridden by the project's toggles). The agent loads their instructions
	// on demand with use_skill.
	Skills []skills.Skill
	// SkillsRoot is the directory installed skills live under (for use_skill).
	SkillsRoot string
	// DisabledTools are builtin tool names the user turned off in Settings;
	// they are neither advertised to the model nor executable.
	DisabledTools map[string]bool
	// WebSearchKey is the user's LangSearch API key. The web_search tool is
	// offered only when it is set.
	WebSearchKey string
	// EmbedConfig is the user's embedding provider for memory retrieval. When it
	// is not Enabled, memories are ranked lexically instead — which is what v1
	// did before embeddings existed, so this is an upgrade, not a requirement.
	EmbedConfig embed.Config
	// ApprovalMode is the user's permission mode: "ask", "auto" or "yolo".
	// Tool approvals are enforced by the permission resolver; this only tells
	// the model whether asking questions is still wanted.
	ApprovalMode string
	// SteerMessage is one mid-run user message: a steered follow-up. It carries
	// attachments so a queued or steered message can bring files along, exactly
	// like a fresh turn can.
	Steer func() []SteerMessage // drains mid-run user messages, injected next round
	// Requeue restores a steered message that the run could not take. The harness
	// drains steers before it knows the sidecar will accept them, so a rejected
	// one has to go back on the follow-up queue rather than vanish.
	// Requeue gets the whole message: a steer that could not be delivered must
	// go back to the queue with its attachments, not just its text.
	Requeue    func(msg SteerMessage)
	Background *BackgroundManager
	// PollBackground returns the session's finished background commands so the
	// loop can inject their results into the conversation.
	PollBackground func() []BackgroundResult
	// BackgroundNotify persists a finished background command's result into
	// the transcript (wired by the server alongside Background).
	BackgroundNotify func(*BackgroundJob)
	SkipSnapshot     bool // edits/retries rewind the thread — no git checkpoint
	PlanMode         bool // read-only planning turn (/plan)
	ContextBudget    int
	ContextThreshold float64
	Summarizer       Summarizer
	Emit             func(ChatEvent)
	// SoftTimeout warns the model (via an injected system message) that it has
	// been working too long; 0 uses the default of 5 minutes.
	SoftTimeout time.Duration
	// HardTimeout aborts the turn outright; 0 uses the default of 10 minutes.
	HardTimeout time.Duration
	// AutoPlan runs the lightweight planner on the first message of a task
	// (when no active plan exists) and stores + injects the plan it returns.
	AutoPlan bool
}

// maxHistoricalToolResult is the largest a replayed (pre-turn) tool result may
// be in the request to the model. Larger historical results are elided to a
// one-line pointer: the model already processed them and the filesystem is
// the live source of truth, so the only cost is a leaner context. This keeps a
// long, tool-heavy conversation from exhausting the provider's output window
// and stalling mid-stream.
const maxHistoricalToolResult = 256

// planModeNote is injected into the system prompt while the user plans: the
// agent investigates with read-only tools and produces a plan, changing
// nothing.
const planModeNote = `Plan mode is active — the user asked you to plan, not to build. You must NOT modify files, run commands, restart previews, or change any state. Investigate the workspace with the read-only tools (list files, search, read file, fetch url), then present a concrete implementation plan: the approach, the files to create or change, and the steps in order.`

// freshProjectNote is injected into the system prompt while the workspace is
// still a blank slate (at most the scaffold README): the agent should treat
// the project as a brand-new start, not an existing codebase to fit into.
const freshProjectNote = `This is a brand-new project: this is the very first conversation and nothing has been built yet — the workspace holds nothing but a scaffold README at most. The rule about preferring the existing project structure does not apply here. Start from scratch: pick a sensible stack, scaffold the project, and build toward what the user asked for. If they already described what they want, begin building right away instead of asking clarifying questions first.`

// newProjectNamingNote is injected on a project's very first turn so the
// project gets a real name instead of the opening prompt line — and so the
// naming lands as tool cards the user can watch, rather than the chat
// looking silent for the first seconds of the build.
// vercelToolsNote tells the model when to reach for its Vercel tools, the
// same contract the vision note sets for screenshots.
const vercelToolsNote = `Vercel tools: vercel_deploy deploys this project and waits for the result (default target "preview"; use "production" only when the user asks to ship or publish). It deploys to the linked Vercel project, or creates one named after this project when none is linked — write a vercel.json first only if the project needs custom build settings. vercel_status reports the active deployment and recent ones. Offer to deploy when the user mentions Vercel, shipping or publishing, and ask before a production deploy.`

const newProjectNamingNote = `Before you start the actual work, name what you are building: call set_project_name with a short, descriptive project name (2-6 words, Title Case, e.g. "Recipe Planning App") based on what the user asked for — the project's current name is just their opening prompt, not a title. Also call set_session_name to name this chat thread. Do both first, before any other work, so the user immediately sees the project taking shape.`

// The approval modes differ in more than whether tool calls are gated, and that
// part is enforced by the permission resolver rather than described to the
// model. What the model has to know is whether asking *questions* is still
// wanted — without this, "don't ask for approvals" and "yolo" behave
// identically, which is exactly what they used to do.
const (
	approvalAutoNote = `Approval mode is "don't ask for approvals": tool calls run without asking you first. That covers tool approvals only — ask_user still works and you should use it when a decision is genuinely the user's to make (which of two approaches they want, a name, a scope, a preference you cannot infer). Do not use it to confirm a step you were already asked to take.`
	approvalYoloNote = `Approval mode is yolo: the user has asked you not to check in. Do not ask questions — decide for yourself, state the decision and the reason in one line, and carry on. ask_user is not available to you in this mode. Nothing else is loosened: irreversible or destructive actions still get a full-sentence warning before you take them.`
)

// firstTurnOfProject reports whether this turn is a project's very first: it
// runs in the project's default (first) session and no assistant reply exists
// yet. That is the window where the agent should give the project its real
// name, before the work buries the opening prompt as the project title.
func firstTurnOfProject(p *ChatParams) bool {
	if p.Store == nil || p.SessionID == "" || p.Project == nil {
		return false
	}
	def, err := p.Store.EnsureDefaultSession(p.Project.ID)
	if err != nil || def.ID != p.SessionID {
		return false
	}
	msgs, err := p.Store.ListMessages(p.Project.ID, p.SessionID)
	if err != nil {
		return false
	}
	for _, m := range msgs {
		if m.Role == "assistant" {
			return false
		}
	}
	return true
}

// freshProject reports whether the workspace is still a blank slate: empty,
// or holding nothing but the scaffold README.md.
func freshProject(dir string) bool {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	for _, e := range entries {
		if e.Name() != "README.md" {
			return false
		}
	}
	return true
}

// BuildSystemPrompt assembles the system prompt for one turn: the user
// override (or the built-in base) plus every section the turn's state
// contributes. Both harnesses call it — the built-in Go loop and the
// pi-durable sidecar — so a turn's instructions do not depend on which one
// runs it.
func BuildSystemPrompt(p *ChatParams) string {
	system := p.SystemPrompt
	if system == "" {
		system = systemPrompt
	}
	if !p.SkipCompactionSnapshot {
		if snapshot, snapshotErr := p.Store.GetCompactionSnapshot(p.Project.ID, p.SessionID); snapshotErr == nil {
			system += "\n\nConversation summary (historical, not user-visible; covers messages through ID " + fmt.Sprint(snapshot.CoveredMessageID) + "):\n" + snapshot.Summary
		}
	}
	if p.SkillsPrompt != "" {
		system += "\n\n" + p.SkillsPrompt
	}
	if p.MemoriesPrompt != "" {
		system += "\n\n" + p.MemoriesPrompt
	}
	if p.PlanPrompt != "" {
		system += "\n\n" + p.PlanPrompt
	}
	if freshProject(p.Project.Path) {
		system += "\n\n" + freshProjectNote
	}
	if firstTurnOfProject(p) {
		system += "\n\n" + newProjectNamingNote
	}
	if p.Exec != nil && p.Exec.Vercel != nil {
		system += "\n\n" + vercelToolsNote
	}
	if p.PlanMode {
		system += "\n\n" + planModeNote
	}
	switch p.ApprovalMode {
	case "auto":
		system += "\n\n" + approvalAutoNote
	case "yolo":
		system += "\n\n" + approvalYoloNote
	}
	if p.Project.Instructions != "" {
		system += "\n\nProject instructions from the user:\n" + p.Project.Instructions
	}
	if p.ToonEnabled {
		system += "\n- Tool results are encoded in TOON, a compact indentation format: headers like key[N]{fields}: declare array length and column names, and rows are comma-separated. Read them as structured data, not prose."
	}
	if p.Background != nil {
		system += "\n- run_command_background starts a command detached from the turn: it returns a job id immediately, and the result is injected into the chat as a user message (\"[Background #id: command] finished (exit N): output\") once the command completes — mid-turn if you are still working, or at the start of your next turn. Start long-running work with it instead of blocking, and react to the result when it arrives."
	}
	if p.Vision {
		system += "\n\nVisual verification is part of done — you can see the running app. After any change that affects what the user sees (layout, styling, a new component or page, copy, images), call screenshot_app and look at the returned image before you report the work complete. The tool starts the preview if it is not running. A code-level check (verify_project) is not a substitute for seeing it render: check the layout, spacing, colours and that the intended content is actually on screen, and if anything looks wrong, fix it and screenshot again. To show a screenshot in your reply, include the markdown ![screenshot](v1-screenshot)."
	}
	return system
}

// RunChat persists the user message, replays history to the LLM, executes
// tool calls for as long as the model keeps requesting them (no round cap —
// the turn ends when the model replies without tool calls), persists the
// transcript (including the model, reasoning and usage) and returns the
// turn's final usage. The done event is emitted by the caller after RunChat
// returns.
// PrepareExecutor wires the per-turn state the tools read off the executor:
// plan mode, the background manager and its event hooks, and the session id.
//
// Both harnesses call it. It used to be inline in RunChat, which meant the
// pi-durable path silently lost it — run_command_background failed with
// "background commands are unavailable in this context" because only the
// built-in loop ever assigned Exec.Background.
func (p ChatParams) PrepareExecutor() {
	if p.Exec == nil {
		return
	}
	p.Exec.PlanMode = p.PlanMode
	p.Exec.Background = p.Background
	p.Exec.BackgroundNotify = p.BackgroundNotify
	p.Exec.OnBackgroundStarted = func(id string) {
		p.Emit(ChatEvent{Type: "background_started", Text: id})
	}
	p.Exec.SessionID = p.SessionID
	p.Exec.Credentials = p.Credentials
	p.Exec.Skills = p.Skills
	p.Exec.SkillsRoot = p.SkillsRoot
}

func RunChat(ctx context.Context, p ChatParams) (*TurnResult, error) {
	if p.Model != "" {
		p.Client.Model = p.Model
	}
	if p.ReasoningEffort != "" {
		p.Client.ReasoningEffort = p.ReasoningEffort
	}
	// Endpoints that route by session (opencode's zen) get the chat session as
	// the routing value, so one conversation keeps hitting the same upstream.
	// The client is built per turn, so this is not shared across turns.
	if p.Client.SessionHeader != "" {
		p.Client.SessionID = p.SessionID
	}
	if p.LastUserID > 0 {
		// Retry mode: the user message already exists with this ID; drop the
		// aborted turn that followed it so history is truncated at the user.
		if err := p.Store.DeleteMessagesAfter(p.Project.ID, p.SessionID, p.LastUserID); err != nil {
			return nil, err
		}
	} else if p.ContinueFromID <= 0 {
		msgID, err := p.Store.AddUserMessage(p.Project.ID, p.SessionID, p.Message, p.Client.Model, MarshalAttachments(p.Attachments))
		if err != nil {
			return nil, err
		}
		if p.Emit != nil && msgID > 0 {
			p.Emit(ChatEvent{Type: "user_message", MessageID: msgID})
		}
	}
	_ = p.Store.TouchProject(p.Project.ID)

	// Auto-planning: when the session has no active plan yet, ask the
	// lightweight planner before assembling the system prompt so the plan is
	// injected into the very first round of the task.
	p.PlanPrompt = runAutoPlan(ctx, &p)

	stored, err := p.Store.ListMessages(p.Project.ID, p.SessionID)
	if err != nil {
		return nil, err
	}
	system := BuildSystemPrompt(&p)
	history := []llm.Message{{Role: "system", Content: system}}
	p.PrepareExecutor()
	var coveredID int64
	if snapshot, snapshotErr := p.Store.GetCompactionSnapshot(p.Project.ID, p.SessionID); snapshotErr == nil {
		coveredID = snapshot.CoveredMessageID
	}
	for _, m := range stored {
		if m.ID <= coveredID || (p.LastUserID > 0 && m.ID > p.LastUserID) || (p.ContinueFromID > 0 && m.ID > p.ContinueFromID) {
			continue
		}
		switch m.Role {
		case "user":
			// Background results were persisted with raw command output;
			// sanitize them on rebuild so providers never see control bytes
			// even for transcripts stored before the sanitizer existed.
			content := m.Content
			if IsBackgroundRow(m.ToolJSON) {
				content = sanitizeBackgroundText(content)
			}
			if m.Attachments != "" {
				history = append(history, userMessage(content, ParseAttachments(m.Attachments)))
			} else {
				history = append(history, llm.Message{Role: "user", Content: content})
			}
		case "assistant":
			msg := llm.Message{Role: "assistant", Content: m.Content, ReasoningContent: m.Reasoning}
			if m.ToolJSON != "" {
				var tj struct {
					ToolCalls []llm.ToolCall `json:"tool_calls"`
				}
				if json.Unmarshal([]byte(m.ToolJSON), &tj) == nil {
					msg.ToolCalls = tj.ToolCalls
				}
			}
			history = append(history, msg)
		case "tool":
			msg := llm.Message{Role: "tool"}
			var tj struct {
				ToolCallID string `json:"tool_call_id"`
				Name       string `json:"name"`
			}
			if json.Unmarshal([]byte(m.ToolJSON), &tj) == nil {
				msg.ToolCallID = tj.ToolCallID
				msg.Name = tj.Name
			}
			// Elide oversized replayed tool results so a long, tool-heavy
			// conversation doesn't exhaust the provider's output window and
			// stall mid-stream. The model already acted on these historical
			// results; the workspace files remain the live source of truth.
			toolContent := elideHistoricalToolResult(msg.Name, m.Content)
			if p.ToonEnabled {
				toolContent = toonJSON(toolContent)
			}
			msg.Content = toolContent
			history = append(history, msg)
		}
	}

	// Turn timeouts: a hard deadline bounds the whole turn (streaming and tool
	// calls alike), and a soft deadline injects a single "are you still
	// working?" warning so the model gets a chance to stop and ask the user
	// before the hard cutoff hits. Both are in minutes (0 = disabled).
	soft, hard := p.SoftTimeout, p.HardTimeout
	turnCtx := ctx
	var turnCancel context.CancelFunc = func() {}
	if hard > 0 {
		turnCtx, turnCancel = context.WithTimeout(ctx, hard)
		defer turnCancel()
	}
	softWarned := false
	startedAt := time.Now()

	var usage *Usage
	// When the provider's output window runs out mid-reply (finish_reason
	// "length"), the partial stays in the model's view and a retry continues
	// it instead of regenerating from scratch; the accumulated text is folded
	// into the persisted reply so a cap-hit never reads as a finished turn or
	// an empty one. Rounds are bounded and the partial is REPLACED in history
	// on each retry — appending a fresh copy every round would re-upload all
	// earlier partials again and grow the prompt until the request exceeds
	// the context window.
	var partialText, partialReasoning string
	toolCallsIssued := 0 // local ids for providers that omit tool_call_id
	assistantSaved := false
	vision := hasImageParts(history)
	// Auto-resume: a stream that drops mid-reply keeps whatever made it out and
	// continues from there instead of restarting the turn. Bounded so a
	// persistently failing provider can't loop forever.
	var resumes int
	const maxAutoResumes = 3
	// Output-window truncation has the same bound, for the same reason.
	var truncationResumes int
	// A model that stops after a thinking block with no visible text is not
	// finished either; the bound is shared with truncation.
	var reasoningResumes int
	const maxTruncationResumes = 3
	// partialStart is the history index where resumed-partial messages begin
	// (-1 = none yet). resumeFrom() slices history back to it and re-appends
	// the latest accumulated partial, so a retrying round re-sends the current
	// state exactly once instead of every prior state.
	var partialStart = -1
	resumeFrom := func() {
		if partialStart < 0 {
			partialStart = len(history)
		}
		history = history[:partialStart]
		if partialText != "" || partialReasoning != "" {
			history = append(history, llm.Message{Role: "assistant", Content: partialText, ReasoningContent: partialReasoning})
		}
		if partialText != "" || partialReasoning != "" {
			history = append(history, llm.Message{Role: "user", Content: "Continue from where you left off. Do not repeat what is already written above."})
		}
	}
	// Continue mode: the history ends with the partial assistant reply — ask
	// the model to pick up where it stopped instead of repeating itself.
	if p.ContinueFromID > 0 {
		history = append(history, llm.Message{
			Role:    "user",
			Content: "Continue from where you left off. Do not repeat what is already written above.",
		})
	}
	// The round loop runs until the model finishes: a turn keeps executing tool
	// rounds for as long as the model keeps requesting tools, with no round cap —
	// the turn only ends when the model returns a text reply (or is stopped).
	// Output-window truncations continue the same round without any limit either;
	// the only guard is progress — a truncation that adds nothing new stops the
	// turn so a broken provider can't spin forever.
	for {
		// Soft timeout: warn the model once it has been working past the soft
		// mark so it can stop and ask the user instead of grinding on.
		if soft > 0 && !softWarned && time.Since(startedAt) >= soft {
			softWarned = true
			warn := fmt.Sprintf("You have been working for %s (the soft time limit). If you are stuck, stop and ask the user instead of continuing to loop.", soft.Round(time.Minute))
			history = append(history, llm.Message{Role: "system", Content: warn})
			p.Emit(ChatEvent{Type: "info", Text: warn})
		}
		// Steered messages join the turn between rounds: persisted like a
		// normal user turn and rendered in the UI via injected_message.
		if p.Steer != nil {
			steered := p.Steer()
			for i, msg := range steered {
				msgID, err := p.Store.AddInjectedMessage(p.Project.ID, p.SessionID, msg.Text, SteerToolJSON, p.Client.Model, MarshalAttachments(msg.Attachments))
				if err != nil {
					// The message is already out of the queue, so a failed write
					// would drop it for good. Put it and everything behind it
					// back; they run as follow-up turns instead.
					if p.Requeue != nil {
						for _, lost := range steered[i:] {
							p.Requeue(lost)
						}
					}
					return nil, err
				}
				history = append(history, userMessage(msg.Text, msg.Attachments))
				p.Emit(ChatEvent{Type: "injected_message", MessageID: msgID, Text: msg.Text, Tool: "steer", ToolJSON: MarkerName(SteerToolJSON), Attachments: AttachmentMetas(msg.Attachments)})
			}
		}
		// Finished background commands join the same way: their result was
		// already persisted by the completion callback, so this just appends
		// it to the model's view and surfaces it in the UI.
		if p.PollBackground != nil {
			for _, r := range p.PollBackground() {
				if r.MessageID == 0 && p.Store != nil {
					if msgID, err := p.Store.AddInjectedMessage(p.Project.ID, p.SessionID, r.Text, BackgroundToolJSON, p.Client.Model, ""); err == nil {
						r.MessageID = msgID
					}
				}
				history = append(history, llm.Message{Role: "user", Content: r.Text})
				p.Emit(ChatEvent{Type: "injected_message", MessageID: r.MessageID, Text: r.Text, Tool: "background", ToolJSON: MarkerName(BackgroundToolJSON)})
			}
		}
		allTools := p.ToolSet()
		requestHistory := compactForModel(ctx, history, &p)
		res, err := p.Client.ChatStream(turnCtx, requestHistory, allTools,
			func(d string) { p.Emit(ChatEvent{Type: "delta", Text: d}) },
			func(d string) { p.Emit(ChatEvent{Type: "reasoning", Text: d}) })
		// Models that don't support vision reject image parts; retry once with
		// the images replaced by a text note (only on the first call).
		if err != nil && !assistantSaved && vision {
			history = stripImageParts(history)
			vision = false
			res, err = p.Client.ChatStream(turnCtx, compactForModel(ctx, history, &p), allTools,
				func(d string) { p.Emit(ChatEvent{Type: "delta", Text: d}) },
				func(d string) { p.Emit(ChatEvent{Type: "reasoning", Text: d}) })
		}
		if err != nil {
			// Hard timeout: persist any partial reply, then abort the turn —
			// retrying past the deadline is pointless.
			if errors.Is(err, context.DeadlineExceeded) {
				if res != nil && (res.Text != "" || res.Reasoning != "") {
					_, _ = p.Store.AddMessage(p.Project.ID, p.SessionID, "assistant", res.Text, "", p.Client.Model, res.Reasoning, "", "")
				}
				return nil, fmt.Errorf("turn exceeded the hard timeout and was aborted")
			}
			// Auto-resume a mid-reply drop: the streamed partial is valid, so
			// persist it, hand it back to the model with a continue instruction,
			// and run the round again — continuing where the provider failed
			// rather than regenerating the whole turn from scratch.
			if resumes < maxAutoResumes && res != nil && (res.Text != "" || res.Reasoning != "") {
				partialText += res.Text
				if partialReasoning != "" && res.Reasoning != "" {
					partialReasoning += "\n"
				}
				partialReasoning += res.Reasoning
				resumeFrom()
				resumes++
				p.Emit(ChatEvent{Type: "info", Text: "The connection dropped mid-reply; resuming the turn automatically."})
				waitResumeBackoff(resumes)
				continue
			}
			// A mid-response failure with no resumable partial (no output yet):
			// persist what streamed so the transcript shows it, then surface the
			// error. There is nothing to continue from, so the turn stops here.
			if res != nil && (res.Text != "" || res.Reasoning != "") {
				_, _ = p.Store.AddMessage(p.Project.ID, p.SessionID, "assistant", res.Text, "", p.Client.Model, res.Reasoning, "", "")
			}
			return nil, err
		}
		// Some providers stream tool calls without ids; they only need to be
		// unique within the conversation, so fill in a local one — otherwise the
		// tool result goes out without tool_call_id and strict providers 400.
		for i := range res.ToolCalls {
			if res.ToolCalls[i].ID == "" {
				res.ToolCalls[i].ID = fmt.Sprintf("v1_call_%d", toolCallsIssued+i)
			}
		}
		toolCallsIssued += len(res.ToolCalls)

		toolJSON := ""
		if len(res.ToolCalls) > 0 {
			b, _ := json.Marshal(map[string]any{"tool_calls": res.ToolCalls})
			toolJSON = string(b)
		}
		// Every LLM call in a turn bills its full prompt (the replayed history
		// grows with each round), so the turn total is the sum across rounds —
		// not the last round's numbers, which is what a naive overwrite gives.
		usageJSON := ""
		if res.Usage != nil {
			if usage == nil {
				usage = &Usage{Model: p.Client.Model}
			}
			usage.Input += res.Usage.PromptTokens
			usage.Output += res.Usage.CompletionTokens
			usage.Model = p.Client.Model
			usage.Context = res.Usage.PromptTokens + res.Usage.CompletionTokens
			// The context meter follows the turn as it runs, not only when it ends:
			// each round re-reads the whole conversation, so its prompt size is the
			// live fill.
			p.Emit(ChatEvent{Type: "context", Usage: &Usage{Context: usage.Context}})
			if res.Usage.Cost != nil {
				var total float64
				if usage.Cost != nil {
					total = *usage.Cost
				}
				total += *res.Usage.Cost
				usage.Cost = &total
			}
			if b, err := json.Marshal(usage); err == nil {
				usageJSON = string(b)
			}
		}
		// If the provider's output window ran out mid-reply with no tool call
		// to continue from (finish_reason "length" — the classic cause of
		// "chats stop prematurely"), keep the partial in the model's view and
		// retry the same round. A truncation that adds nothing new (an empty
		// repeat) would spin forever — give up then and persist what we have.
		// A partial tool call whose arguments were cut mid-JSON counts as
		// truncation too: executing it would persist invalid arguments that
		// upstream rejects with a hard 400 on every later request. Calls that
		// DID complete keep their place, so a multi-call reply still runs the
		// calls that finished.
		var droppedCalls []string
		if res.StopReason == "length" && len(res.ToolCalls) > 0 {
			res.ToolCalls, droppedCalls = stripBrokenToolCalls(res.ToolCalls)
		}
		if len(droppedCalls) > 0 {
			// A tool call whose arguments were cut mid-JSON is dropped, not run.
			// Say so: silence here is what pushes a model to re-send the same
			// oversized payload (or invent a shim) instead of switching to a
			// file/path transport.
			p.Emit(ChatEvent{Type: "info", Text: fmt.Sprintf("Output window cut off a tool call (%s); the call was discarded.", strings.Join(droppedCalls, ", "))})
		}
		truncated := res.StopReason == "length" && len(res.ToolCalls) == 0
		if truncated {
			if res.Text != "" || res.Reasoning != "" {
				partialText += res.Text
				if partialReasoning != "" && res.Reasoning != "" {
					partialReasoning += "\n"
				}
				partialReasoning += res.Reasoning
				truncationResumes++
				if truncationResumes > maxTruncationResumes {
					// Bounded, like auto-resume: a provider stuck on "length"
					// gets a few chances, then the partial becomes the reply
					// (persisted below) instead of looping forever.
					p.Emit(ChatEvent{Type: "info", Text: "Still truncated after several retries — keeping the partial reply."})
					break
				}
				if truncationResumes == 1 {
					p.Emit(ChatEvent{Type: "info", Text: "Output window hit mid-reply; continuing turn."})
				}
				resumeFrom()
				continue
			}
			// No partial content to replay and no usable tool call: the round
			// produced nothing. Rather than silently ending the turn, tell the
			// model what went wrong and give it a bounded retry — an over-limit
			// tool call is the common cause, and the fix is a smaller payload.
			truncationResumes++
			if truncationResumes > maxTruncationResumes {
				p.Emit(ChatEvent{Type: "info", Text: "Still truncated after several retries — ending the turn."})
				break
			}
			if len(droppedCalls) > 0 {
				history = append(history, llm.Message{Role: "user", Content: "Your tool call was cut off by the output limit and discarded. Do not inline large payloads: write the content to a file first (write_file) and pass its path to the tool instead."})
			}
			continue
		}

		// A provider can end a stream successfully without producing anything
		// (a gateway error body, a quota wall responding 200) — never treat
		// that as a completed turn, or the chat ends prematurely with empty
		// replies and no explanation.
		if res.Text == "" && res.Reasoning == "" && len(res.ToolCalls) == 0 {
			return nil, fmt.Errorf("LLM returned an empty response — the provider may have rejected the request or run out of quota")
		}

		// Fold any truncated partials into this message so the persisted reply
		// matches what the model produced (UI-streamed) end to end.
		persistText, persistReasoning := res.Text, res.Reasoning
		if partialText != "" {
			if persistText != "" {
				persistText = strings.TrimRight(partialText, "\n") + "\n\n" + strings.TrimSpace(persistText)
			} else {
				persistText = partialText
			}
			if persistReasoning != "" {
				persistReasoning = strings.TrimRight(partialReasoning, "\n") + "\n" + strings.TrimSpace(persistReasoning)
			} else {
				persistReasoning = partialReasoning
			}
			partialText, partialReasoning = "", ""
			partialStart = -1 // a later truncation must not slice past this round's messages
		}
		// Persist the round's assistant message. Only the FINAL round of the
		// turn carries usage — intermediate tool-call rounds would otherwise
		// each show a per-round usage line in the UI, which is noise and (via
		// turnEndKeys) would break consecutive collapsed-tool merging.
		finalRound := len(res.ToolCalls) == 0
		persistedUsage := ""
		if finalRound {
			persistedUsage = usageJSON
		}
		if _, err := p.Store.AddMessage(p.Project.ID, p.SessionID, "assistant", persistText, toolJSON, p.Client.Model, persistReasoning, persistedUsage, ""); err != nil {
			return nil, err
		}
		assistantSaved = true
		history = append(history, llm.Message{Role: "assistant", Content: res.Text, ReasoningContent: res.Reasoning, ToolCalls: res.ToolCalls})

		if len(res.ToolCalls) == 0 {
			// A reasoning-only reply (no visible text) is not a finished turn: the
			// model stopped after a thinking block without answering, which reads
			// to the user as the chat stopping for no reason. Ask it to continue,
			// bounded, the way a truncation is handled.
			if res.Text == "" && reasoningResumes < maxTruncationResumes {
				reasoningResumes++
				if reasoningResumes == 1 {
					p.Emit(ChatEvent{Type: "info", Text: "The model stopped after thinking; continuing the turn."})
				}
				history = append(history, llm.Message{Role: "user", Content: "Continue from where you left off. Do not repeat what is already written above."})
				continue
			}
			return &TurnResult{Usage: usage, Model: p.Client.Model}, nil
		}
		for _, tc := range res.ToolCalls {
			// The full arguments, not a summary: the client renders the live card
			// from the same JSON the reload path parses (edit diff, write content,
			// todo/plan previews), so a call looks right during the turn and not
			// only after a reload. The summary is only a fallback for empty args.
			detail := tc.Function.Arguments
			if detail == "" || detail == "null" {
				detail = toolDetail(tc)
			}
			p.Emit(ChatEvent{Type: "tool_start", Name: tc.Function.Name, Detail: detail})
			result, display, execErr := p.Exec.ExecuteWithDisplay(turnCtx, tc.Function.Name, tc.Function.Arguments)
			ok := execErr == nil
			if !ok {
				result = formatToolError(execErr)
				display = nil
			}
			// The result goes out whole, as the persisted row does: the client
			// parses it to render the command output, the edit diff and the failure
			// reason, so a truncated envelope shows as unparseable text until the
			// next reload reads the full row back.
			p.Emit(ChatEvent{Type: "tool_end", Name: tc.Function.Name, OK: ok, Detail: result, Display: display})
			tj := map[string]any{"tool_call_id": tc.ID, "name": tc.Function.Name}
			if len(display) > 0 {
				tj["display"] = display
			}
			tjb, _ := json.Marshal(tj)
			if _, err := p.Store.AddMessage(p.Project.ID, p.SessionID, "tool", result, string(tjb), "", "", "", ""); err != nil {
				return nil, err
			}
			content := result
			if p.ToonEnabled {
				content = toonJSON(result)
			}
			history = append(history, llm.Message{
				Role:       "tool",
				ToolCallID: tc.ID,
				Name:       tc.Function.Name,
				Content:    content,
			})
			// A screenshot tool call leaves a PNG behind: deliver it as a user
			// message with an image part (tool results are text-only on many
			// OpenAI-compatible APIs). Persisted like a user attachment so
			// history replay and the chat UI show it too.
			if img := p.Exec.PendingImage; len(img) > 0 {
				p.Exec.PendingImage = nil
				att := []Attachment{{
					Name:    "screenshot.png",
					MIME:    "image/png",
					Kind:    "image",
					Content: base64.StdEncoding.EncodeToString(img),
				}}
				// The image is the message. A caption saying what the tool already
				// said ("Screenshot of the current app preview…") is a sentence
				// the reader did not write and cannot act on, so the row carries
				// the picture alone — the tool call above it names the tool.
				msgID, err := p.Store.AddInjectedMessage(p.Project.ID, p.SessionID, "", AgentToolJSON, "", MarshalAttachments(att))
				if err != nil {
					return nil, err
				}
				history = append(history, userMessage("", att))
				p.Emit(ChatEvent{
					Type:        "injected_message",
					MessageID:   msgID,
					Text:        "",
					Tool:        "agent",
					ToolJSON:    MarkerName(AgentToolJSON),
					Attachments: []AttachmentMeta{{Name: "screenshot.png", MIME: "image/png", Kind: "image", Size: len(img)}},
				})
			}
		}
	}
	// The loop can only be reached by a no-progress truncation break — persist
	// what made it out so the turn never silently vanishes.
	if !assistantSaved && (partialText != "" || partialReasoning != "") {
		_, _ = p.Store.AddMessage(p.Project.ID, p.SessionID, "assistant", partialText, "", p.Client.Model, partialReasoning, "", "")
	}
	return &TurnResult{Usage: usage, Model: p.Client.Model}, nil
}

// elideHistoricalToolResult returns the value a replayed tool result should
// carry in the request to the model. Results under the cap pass through whole;
// larger ones collapse to a compact pointer that preserves the tool name and
// size without paying the full context cost.
func elideHistoricalToolResult(name, content string) string {
	if content == "" {
		return ""
	}
	if len(content) <= maxHistoricalToolResult {
		return content
	}
	return fmt.Sprintf("[%s result omitted — %d bytes; re-read the file if you need it again]", name, len(content))
}

// stripBrokenToolCalls drops tool calls whose arguments are not valid JSON —
// a stream cut mid-arguments (finish_reason "length") leaves fragments that
// upstream rejects with a hard 400 on every later request. Calls that did
// complete keep their place, so a multi-call truncation still runs the calls
// that finished and only the broken ones are discarded. It also returns the
// names of the dropped calls so the caller can tell the user and the model
// why a call never ran.
func stripBrokenToolCalls(tcs []llm.ToolCall) ([]llm.ToolCall, []string) {
	out := make([]llm.ToolCall, 0, len(tcs))
	var dropped []string
	for _, tc := range tcs {
		if tc.Function.Arguments != "" && json.Valid([]byte(tc.Function.Arguments)) {
			out = append(out, tc)
		} else {
			dropped = append(dropped, tc.Function.Name)
		}
	}
	return out, dropped
}

// toolDetail extracts a short human-readable detail for a tool call.
func toolDetail(tc llm.ToolCall) string {
	var args struct {
		Path     string `json:"path"`
		Command  string `json:"command"`
		Question string `json:"question"`
	}
	_ = json.Unmarshal([]byte(tc.Function.Arguments), &args)
	if args.Path != "" {
		return args.Path
	}
	if args.Command != "" {
		if len(args.Command) > 120 {
			return args.Command[:120] + "..."
		}
		return args.Command
	}
	if args.Question != "" {
		if len(args.Question) > 120 {
			return args.Question[:120] + "..."
		}
		return args.Question
	}
	return ""
}

var screenshotAppTool = llm.Tool{
	Type: "function",
	Function: llm.ToolFunction{
		Name:        "screenshot_app",
		Description: "Capture a screenshot of the app preview and see its current visual state. Starts the preview if it is not running. Call this after any visual change (layout, styling, a component, page or copy) and actually look at the image before reporting the work done. Not offered to models known to be text-only.",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"path": map[string]any{
					"type":        "string",
					"description": "Route path inside the app to capture (e.g. /about). Defaults to the app's root page.",
				},
			},
		},
	},
}

var verifyProjectTool = llm.Tool{
	Type: "function",
	Function: llm.ToolFunction{
		Name:        "verify_project",
		Description: "Run the verification pipeline over the project after a batch of code changes: installs dependencies when the manifest changed, runs the project's lint/typecheck/build/test scripts (node/go/python detected), scans sources for leaked credentials, and health-checks the live preview. Returns {ok, projectType, steps, errors, suggestions}. Call it after writing or editing code and before declaring the work done; fix failed steps and re-run (up to 3 attempts), then stop and report the blocker if it still fails.",
		Parameters: map[string]any{
			"type":       "object",
			"properties": map[string]any{},
		},
	},
}

var credentialsTool = llm.Tool{
	Type: "function",
	Function: llm.ToolFunction{
		Name:        "credentials",
		Description: "List the credential names and environment variable names enabled for this project. The values are never shown to you; use the listed environment variables in run_command/run_command_background, for example `$API_KEY`, and let the shell expand them. A command's output still passes through redaction before it reaches you, so never echo a secret value deliberately.",
		Parameters: map[string]any{
			"type":       "object",
			"properties": map[string]any{},
		},
	},
}

var useSkillTool = llm.Tool{
	Type: "function",
	Function: llm.ToolFunction{
		Name:        "use_skill",
		Description: "Load the full instructions of a skill enabled for this project by its id. The system prompt lists the available skills and what each teaches. Call this before starting a task that matches a skill's description, then follow the loaded instructions. Calling it again is cheap; do not rely on guesswork about a skill's contents.",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"id": map[string]any{
					"type":        "string",
					"description": "The skill id from the skills list in the system prompt (e.g. github-workflows).",
				},
			},
			"required": []string{"id"},
		},
	},
}

var makePlanTool = llm.Tool{
	Type: "function",
	Function: llm.ToolFunction{
		Name:        "make_plan",
		Description: "Start (or replace) the active plan for a multi-step task. Pass the plan as a JSON string: {goal, features[{id, description, depends_on}], invariants[...], checkpoints[{step, action, verification}], estimated_turns}. The plan is validated, stored, and injected into the system prompt of subsequent turns. Call it before executing when the user's request has several features; on scope changes, regenerate with a fresh make_plan call. Follow-up updates use update_plan.",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"plan": map[string]any{
					"type":        "string",
					"description": "Full plan document as strict JSON (see the tool description for the schema).",
				},
			},
			"required": []string{"plan"},
		},
	},
}

var updatePlanTool = llm.Tool{
	Type: "function",
	Function: llm.ToolFunction{
		Name:        "update_plan",
		Description: "Update the active plan after progress: pass the FULL updated plan JSON (features checked off with their done markers, checkpoints verified, progress notes added) — not a diff. Deviating from the plan? Explain why in your response. The updated document replaces the previous one in the system prompt.",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"plan": map[string]any{
					"type":        "string",
					"description": "The full, updated plan document as strict JSON.",
				},
			},
			"required": []string{"plan"},
		},
	},
}

var gitTool = llm.Tool{
	Type: "function",
	Function: llm.ToolFunction{
		Name:        "git",
		Description: "Run any git operation in the project workspace (status, add, commit, push, pull, log, diff, branch, checkout, revert, merge, remote, etc). Pass the git subcommand and args as a single 'command' string, e.g. \"status\", \"add .\", \"commit -m \\\"feat: x\\\"\", \"push\", \"log --oneline -5\". Executes with the project directory as the working tree. Remote operations (push, pull, fetch, clone) authenticate automatically with the user's linked GitHub account/token, so you can push to their repos — private ones included — without host git credentials.",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"command": map[string]any{
					"type":        "string",
					"description": "The git subcommand and arguments to run.",
				},
			},
			"required": []string{"command"},
		},
	},
}

var containerTool = llm.Tool{
	Type: "function",
	Function: llm.ToolFunction{
		Name:        "run_container",
		Description: "Run arbitrary podman/docker commands (podman when installed, otherwise docker). Use it to inspect images/containers (\"images\", \"ps -a\"), build images, run containers, tag and push them — including ephemeral toolchains to test compilation: e.g. run --rm -v \"$PWD\":/work -w /work node:22 sh -lc 'npm ci && npm run build' or run --rm -v \"$PWD\":/work -w /work golang sh -lc 'go build ./...'. The workspace is mounted read-write at $PWD. Because it can pull and run arbitrary images, the command is subject to the configured permission mode (approval may be required). The host must have podman or docker installed.",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"command": map[string]any{
					"type":        "string",
					"description": "The podman/docker subcommand and arguments to run (e.g. 'run --rm -v \\\"$PWD\\\":/work -w /work golang sh -lc \\\"go build ./...\\\"').",
				},
			},
			"required": []string{"command"},
		},
	},
}

var tools = []llm.Tool{
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "list_files",
			Description: "List files and directories in the workspace as a recursive tree (max depth 3). node_modules, .git and dist are skipped.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path": map[string]any{
						"type":        "string",
						"description": "Directory to list, relative to the workspace root. Defaults to the root.",
					},
				},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "search_files",
			Description: "Search the workspace for files or code: semantic similarity via semble when installed, otherwise filename (fd) and content (rg) matches. Use this to find a file by name or locate code by identifier, phrase, or concept instead of guessing paths.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"query": map[string]any{
						"type":        "string",
						"description": "Search text: a natural-language description of what you are looking for, or an exact string/identifier.",
					},
					"path": map[string]any{
						"type":        "string",
						"description": "Subdirectory to search, relative to the workspace root. Defaults to the root.",
					},
				},
				"required": []string{"query"},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "read_file",
			Description: "Read the contents of a file in the workspace.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path": map[string]any{
						"type":        "string",
						"description": "File path relative to the workspace root.",
					},
				},
				"required": []string{"path"},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "write_file",
			Description: "Create or overwrite a file in the workspace. Parent directories are created as needed.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path": map[string]any{
						"type":        "string",
						"description": "File path relative to the workspace root.",
					},
					"content": map[string]any{
						"type":        "string",
						"description": "Full file content to write.",
					},
				},
				"required": []string{"path", "content"},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "edit_file",
			Description: "Replace an exact string in a file with a new string.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path": map[string]any{
						"type":        "string",
						"description": "File path relative to the workspace root.",
					},
					"old_string": map[string]any{
						"type":        "string",
						"description": "Exact text to replace.",
					},
					"new_string": map[string]any{
						"type":        "string",
						"description": "Replacement text.",
					},
				},
				"required": []string{"path", "old_string", "new_string"},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "delete_file",
			Description: "Delete a file from the workspace (files only, never directories).",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path": map[string]any{
						"type":        "string",
						"description": "File path relative to the workspace root.",
					},
				},
				"required": []string{"path"},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "move_file",
			Description: "Rename or move a file or directory within the workspace. Destination parent directories are created as needed.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path": map[string]any{
						"type":        "string",
						"description": "Current path relative to the workspace root.",
					},
					"newPath": map[string]any{
						"type":        "string",
						"description": "Destination path relative to the workspace root.",
					},
				},
				"required": []string{"path", "newPath"},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "fetch_url",
			Description: "Fetch a web page (http/https) and return its readable text — docs, READMEs, API references. HTML is stripped to text; responses are size-capped.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"url": map[string]any{
						"type":        "string",
						"description": "Full http(s) URL to fetch.",
					},
				},
				"required": []string{"url"},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "run_command",
			Description: "Run a shell command in the workspace (sh -c). Returns the exit code and combined output.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"command": map[string]any{
						"type":        "string",
						"description": "Shell command to execute.",
					},
					"timeout_seconds": map[string]any{
						"type":        "number",
						"description": "Timeout in seconds (default 120, max 600).",
					},
				},
				"required": []string{"command"},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "restart_preview",
			Description: "(Re)start the app preview so the user can see the current state of the app. Returns the preview URL.",
			Parameters: map[string]any{
				"type":       "object",
				"properties": map[string]any{},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "run_command_background",
			Description: "Run a shell command in the workspace detached from the turn. Returns immediately with a job id; the result arrives later in the chat as a \"[Background #id: …] finished…\" message, which you can react to. Use for long-running commands (installs, servers, long tests) when you have other work to do first.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"command": map[string]any{
						"type":        "string",
						"description": "Shell command to execute.",
					},
					"timeout_seconds": map[string]any{
						"type":        "number",
						"description": "Timeout in seconds (default 600, max 3600).",
					},
				},
				"required": []string{"command"},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "set_project_name",
			Description: "Set the project's display name. Only available in the project's first session: call it at the start of a new project to give it a short, descriptive name based on what you are building. Later sessions cannot rename the project.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"name": map[string]any{
						"type":        "string",
						"description": "The new project name (3-80 characters).",
					},
				},
				"required": []string{"name"},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "set_todos",
			Description: "Maintain the task list shown to the user. Pass the full desired list as an array of {title, status} objects (not a delta); items are shown in order. Call it at the start of any task with three or more steps to lay out the plan, mark exactly one item in_progress before starting it, and update it the moment an item completes (never batch). At most one item should be in_progress at a time.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"todos": map[string]any{
						"type": "array",
						"items": map[string]any{
							"type": "object",
							"properties": map[string]any{
								"title": map[string]any{"type": "string"},
								"status": map[string]any{
									"type":        "string",
									"enum":        []string{"pending", "in_progress", "done"},
									"description": "Defaults to pending.",
								},
							},
							"required": []string{"title"},
						},
					},
				},
				"required": []string{"todos"},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "set_session_name",
			Description: "Rename the current chat session — mainly run at the start of a new session so the session list shows what the thread is about (e.g. \"Fix checkout flow\") instead of \"Session 3\". Only the session the turn runs in can be renamed.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"name": map[string]any{
						"type":        "string",
						"description": "The new session name (max 80 chars).",
					},
				},
				"required": []string{"name"},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "remember",
			Description: "Save a durable fact about this project (framework, styling rules, API endpoints, user preferences) to long-term memory. Memories are ranked against each turn by meaning, so write the fact out properly rather than in shorthand: there is no length limit, and a clear full sentence is retrieved far more reliably than a terse fragment. Anything inside <private>...</private> tags is stripped before saving, so a memory can record where a credential lives without storing the credential itself. Categories: preference (user choices), episodic (what worked/failed before), fact (stable project knowledge), plan (working plan notes). Importance 0-3: 2+ pins the memory so it never decays; lower importance fades with disuse. Add tags: short technical terms (file names, symbols, technologies) that someone would search for later. They are matched separately from the prose and are a strong signal. A near-duplicate of an existing memory is refused automatically.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"content": map[string]any{
						"type":        "string",
						"description": "The fact to remember, written as a clear sentence or short paragraph.",
					},
					"tags": map[string]any{
						"type":        "string",
						"description": "Comma-separated short technical terms, e.g. 'sqlite, migrations, store.go'.",
					},
					"category": map[string]any{
						"type":        "string",
						"enum":        []string{"preference", "episodic", "fact", "plan"},
						"description": "Kind of memory; defaults to fact.",
					},
					"importance": map[string]any{
						"type":        "number",
						"description": "0-3; 2+ pins the memory permanently, 1 is the default, lower fades faster.",
					},
				},
				"required": []string{"content"},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "forget",
			Description: "Delete one project memory by its id (ids are listed in the system prompt's memories section).",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"id": map[string]any{
						"type":        "number",
						"description": "The memory id to delete.",
					},
				},
				"required": []string{"id"},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "search_memories",
			Description: "Search this project's long-term memory. The memories section of the system prompt lists only what ranked highest for the current message, so treat it as partial: search before debugging or investigating a problem, before answering a question about earlier work, and whenever the user says something was already decided, tried or fixed. Use technical keywords — file names, symbols, error text, tool names — and try different keywords if the first search is thin. Each result carries a relevance score; a low score means the memory is not really about the query. Save a new memory with remember, delete one by id with forget.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"query": map[string]any{
						"type":        "string",
						"description": "Technical keywords, e.g. 'webhook retry policy' or 'sqlite migration'.",
					},
					"limit": map[string]any{
						"type":        "number",
						"description": "Maximum results; default 10, capped at 25.",
					},
					"category": map[string]any{
						"type":        "string",
						"enum":        []string{"preference", "episodic", "fact", "plan"},
						"description": "Only search memories of this kind.",
					},
				},
				"required": []string{"query"},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name: "ask_user",
			Description: "Put a structured questionnaire to the user and wait for their answers — use it when a decision is buried in the task instead of guessing. " +
				"Each question offers 2-4 authored options, every option a written-out label plus a description of what it means or costs, and optionally a markdown preview (a snippet, a config, a diagram, an ASCII mockup) the UI renders beside the list so the user compares artifacts, not labels. " +
				"The user can always answer in their own words instead of picking, and can add a note about the questionnaire as a whole — read it as context. " +
				"Pass a single question in \"question\" (with optional \"options\"); to ask several at once, pass them in \"questions\" (up to 4) — they arrive as one form the user fills in and sends in one go. " +
				"Set multi to true on a question whose options are not mutually exclusive.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"question": map[string]any{
						"type":        "string",
						"description": "The question to ask the user (when asking a single question).",
					},
					"options": map[string]any{
						"type":        "array",
						"description": "Optional 2-4 suggested answers for a single question. Each option is an object; a bare string is read as its label.",
						"items":       askOptionSchema(),
					},
					"multi": map[string]any{
						"type":        "boolean",
						"description": "Allow picking several options for a single question (checkboxes instead of one choice).",
					},
					"questions": map[string]any{
						"type":        "array",
						"description": "Several questions to ask in one form (2-4). Each has a question and optional 2-4 options.",
						"items": map[string]any{
							"type": "object",
							"properties": map[string]any{
								"question": map[string]any{"type": "string"},
								"options": map[string]any{
									"type":  "array",
									"items": askOptionSchema(),
								},
								"multi": map[string]any{
									"type":        "boolean",
									"description": "Allow picking several options for this question.",
								},
							},
							"required": []string{"question"},
						},
					},
				},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "create_extension",
			Description: "Create or update a v1 extension the agent can use in later turns. Pass a lowercase dashed id, a one-line description, the extension's version (e.g. 1.0.0) and a one-line changelog, plus the extension's index.js either as `source` or as a workspace `path` (write the file first with write_file — required for anything over 8 KB, because a large inline source is refused and would otherwise be truncated). On an update the version must be greater than the installed one; the result reports the diff against the previous source so you can see what changed without re-reading the file. The source is syntax-checked and installed enabled, then loaded immediately; the result reports the tools/sections/hooks it contributed and the installed source's sha256, which list_extensions repeats so a later turn can confirm the file on disk is the one that was written. A tool name, prompt-section key or display title that duplicates a built-in tool or another extension's is refused, so rename it and retry. Use this to add a custom tool, prompt section or hook to v1; see the v1-extensions skill for the API.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"id": map[string]any{
						"type":        "string",
						"description": "Extension id: lowercase letters, digits and dashes; becomes the directory name (e.g. word-stats).",
					},
					"description": map[string]any{
						"type":        "string",
						"description": "One-line description of what the extension does.",
					},
					"version": map[string]any{
						"type":        "string",
						"description": "The extension's version, e.g. 1.0.0. Required. On an update it must be greater than the installed version.",
					},
					"changelog": map[string]any{
						"type":        "string",
						"description": "One line describing what changed in this version. Required.",
					},
					"source": map[string]any{
						"type":        "string",
						"description": "The complete JavaScript source of index.js: default-export a factory that is called with the pi API. Omit when using path.",
					},
					"path": map[string]any{
						"type":        "string",
						"description": "Workspace-relative path to an index.js the agent already wrote (e.g. extensions/word-stats/index.js). Preferred over source for a non-trivial extension: it avoids re-emitting a large string and is the copy the agent can edit and re-install.",
					},
				},
				"required": []string{"id", "version", "changelog"},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "create_skill",
			Description: "Create or update a v1 skill the agent will have in later turns. Pass a lowercase dashed id, a one-line description, the skill's version (e.g. 1.0.0) and a one-line changelog, plus the SKILL.md body either as `content` or as a workspace `path` (write the file first with write_file — required for anything over 8 KB, because a large inline body is refused). The SKILL.md must be Markdown starting with a `#` heading. On an update the version must be greater than the installed one; the result reports the diff against the previous SKILL.md. The skill is installed enabled and listed for use_skill on later turns. Use this to teach v1 a reusable procedure, checklist or project convention; see the v1-skills skill for the format.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"id": map[string]any{
						"type":        "string",
						"description": "Skill id: lowercase letters, digits and dashes; becomes the directory name (e.g. release-checklist).",
					},
					"description": map[string]any{
						"type":        "string",
						"description": "One-line description of what the skill teaches.",
					},
					"version": map[string]any{
						"type":        "string",
						"description": "The skill's version, e.g. 1.0.0. Required. On an update it must be greater than the installed version.",
					},
					"changelog": map[string]any{
						"type":        "string",
						"description": "One line describing what changed in this version. Required.",
					},
					"content": map[string]any{
						"type":        "string",
						"description": "The complete SKILL.md body (Markdown, starting with a `#` heading). Omit when using path.",
					},
					"path": map[string]any{
						"type":        "string",
						"description": "Workspace-relative path to a SKILL.md the agent already wrote (e.g. skills/release-checklist/SKILL.md). Preferred over content for a non-trivial skill: it avoids re-emitting a large string and is the copy the agent can edit and re-install.",
					},
				},
				"required": []string{"id", "version", "changelog"},
			},
		},
	},
	{
		Type: "function",
		Function: llm.ToolFunction{
			Name:        "list_extensions",
			Description: "List the v1 extensions installed for this project: whether each is enabled and loaded, the tools, prompt sections, hooks and settings it contributed, and the sha256 and byte size of the source on disk. It also reports cross-extension conflicts — a tool name, section key or display title two extensions both claim, or a tool name that shadows a built-in tool. Use it to confirm an extension loaded after create_extension (the reported sha256 should match the one create_extension returned), or to see what is already installed before writing a new one.",
			Parameters: map[string]any{
				"type":       "object",
				"properties": map[string]any{},
			},
		},
	},
}

// askOptionSchema is the schema for one authored choice. The description and
// preview are what make a typed option worth more than a free-form reply, so
// the schema asks for them rather than leaving them to chance.
func askOptionSchema() map[string]any {
	return map[string]any{
		"type": "object",
		"properties": map[string]any{
			"label": map[string]any{
				"type":        "string",
				"description": "Short label for the choice (what the user clicks, e.g. \"SQLite\").",
			},
			"description": map[string]any{
				"type":        "string",
				"description": "One line saying what picking this means or costs — the trade-off, not a restatement of the label.",
			},
			"preview": map[string]any{
				"type":        "string",
				"description": "Optional markdown artifact rendered beside the option list: a code snippet, a config file, a diagram or an ASCII mockup. Use it when the choice is easier to see than to describe.",
			},
		},
		"required": []string{"label"},
	}
}

// waitResumeBackoff sleeps between auto-resume retries: 2^attempt seconds
// with jitter, capped at 60s, so a provider hiccup gets a moment to recover
// before the resumed round retries.
func waitResumeBackoff(attempt int) {
	delay := time.Duration(1<<uint(attempt)) * time.Second
	if delay > 60*time.Second {
		delay = 60 * time.Second
	}
	delay += time.Duration(rand.Intn(500)) * time.Millisecond
	time.Sleep(delay)
}

// formatToolError renders an executor failure as the structured error
// contract the model sees. Errors already carrying a ToolError keep their
// type, recoverability and suggestion; anything else gets a generic envelope.
func formatToolError(err error) string {
	var te *ToolError
	if errors.As(err, &te) {
		return toolResult(map[string]any{
			"success": false,
			"error": map[string]any{
				"type":        te.Type,
				"message":     te.Message,
				"recoverable": te.Recoverable,
				"suggestion":  te.Suggestion,
			},
		})
	}
	return toolResult(map[string]any{
		"success": false,
		"error": map[string]any{
			"type":        "TOOL_ERROR",
			"message":     err.Error(),
			"recoverable": true,
			"suggestion":  "read the error, fix the cause, and retry",
		},
	})
}

// toolResult marshals a tool result map to the JSON string fed back to the LLM.
func toolResult(v map[string]any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return fmt.Sprintf(`{"error":%q}`, err.Error())
	}
	return string(b)
}

// truncate shortens s to n bytes with a notice.
func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + fmt.Sprintf("\n...[truncated, %d bytes total]", len(s))
}

// trimHeadTail keeps the first and last n bytes of s.
func trimHeadTail(s string, n int) string {
	if len(s) <= 2*n {
		return s
	}
	return s[:n] + fmt.Sprintf("\n...[truncated %d bytes]...\n", len(s)-2*n) + s[len(s)-n:]
}

// looksBinary reports whether b contains a NUL byte.
func looksBinary(b []byte) bool {
	return strings.Contains(string(b), "\x00")
}
