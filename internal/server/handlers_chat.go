package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"v1/internal/agent"
	"v1/internal/credentials"
	"v1/internal/gitops"
	"v1/internal/llm"
	"v1/internal/sanitize"
	"v1/internal/screenshot"
	"v1/internal/store"
)

// compactTimeout bounds one compaction summarization call.
const compactTimeout = 10 * time.Minute

// Attachment caps keep a single turn's stored message sane. There is no size
// cap: large files are accepted and bounded for the model instead — images are
// scaled to the inline limits (agent.NormalizeImageAttachments) and oversized
// text is truncated when the model message is built (agent.InlineTextAttachment).
const (
	maxAttachmentsPerMsg = 6
	// maxChatBody bounds the request body as a transport guard, so a pathological
	// upload cannot exhaust memory. It is not a per-file limit; the SPA scales
	// images before upload, so only a direct API client could approach it.
	maxChatBody = 256 << 20
)

// validateAttachments returns an error message for invalid attachment lists,
// or "" when the list is fine.
func validateAttachments(atts []agent.Attachment) string {
	if len(atts) > maxAttachmentsPerMsg {
		return fmt.Sprintf("too many attachments (max %d)", maxAttachmentsPerMsg)
	}
	for _, a := range atts {
		if a.Name == "" {
			return "attachment name is required"
		}
		switch a.Kind {
		case "image", "text":
		default:
			return fmt.Sprintf("unsupported attachment kind %q (use text or image)", a.Kind)
		}
	}
	return ""
}

// ---- messages ----

// chatSessionID resolves the request's sessionId, falling back to the
// project's default chat session (creating it when the project has none).
func (s *Server) chatSessionID(p *store.Project, sessionID string) string {
	if sessionID != "" {
		return sessionID
	}
	cs, err := s.st.EnsureDefaultSession(p.ID)
	if err != nil {
		return ""
	}
	return cs.ID
}

func (s *Server) handleListMessages(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	sessionID := s.chatSessionID(p, r.URL.Query().Get("sessionId"))
	if sessionID == "" {
		writeError(w, http.StatusInternalServerError, "failed to resolve chat session")
		return
	}
	// Chunked history: `limit` asks for one page and `before` walks backwards
	// from a message id. Without `limit` the whole transcript is returned as a
	// plain array, which is what every other caller of this endpoint expects.
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	before, _ := strconv.ParseInt(r.URL.Query().Get("before"), 10, 64)
	if limit < 0 {
		limit = 0
	}
	msgs, hasMore, err := s.st.ListMessagesPage(p.ID, sessionID, before, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	type usageJSON struct {
		Input  int64  `json:"input"`
		Output int64  `json:"output"`
		Model  string `json:"model"`
	}
	type attachmentMeta struct {
		Name string `json:"name"`
		MIME string `json:"mime"`
		Kind string `json:"kind"`
		Size int    `json:"size"`
	}
	type messageJSON struct {
		ID          int64            `json:"id"`
		Role        string           `json:"role"`
		Content     string           `json:"content"`
		Tool        json.RawMessage  `json:"tool,omitempty"`
		Model       string           `json:"model,omitempty"`
		Reasoning   string           `json:"reasoning,omitempty"`
		Usage       *usageJSON       `json:"usage,omitempty"`
		Attachments []attachmentMeta `json:"attachments,omitempty"`
		CreatedAt   int64            `json:"createdAt"`
	}
	out := []messageJSON{}
	for _, m := range msgs {
		mj := messageJSON{ID: m.ID, Role: m.Role, Content: m.Content, Model: m.Model, Reasoning: m.Reasoning, CreatedAt: m.CreatedAt}
		if m.ToolJSON != "" {
			switch {
			case json.Valid([]byte(m.ToolJSON)):
				mj.Tool = json.RawMessage(m.ToolJSON)
			case agent.IsBackgroundRow(m.ToolJSON):
				// Rows written before the background marker became a JSON string.
				// Normalising them keeps old transcripts loadable AND keeps their
				// distinct background styling, instead of failing the whole list.
				mj.Tool = json.RawMessage(agent.BackgroundToolJSON)
			default:
				// Unrecognised non-JSON tool_json: drop it rather than let one bad
				// row make the entire chat unreadable.
				log.Printf("messages: dropping malformed tool_json on message %d (%s)", m.ID, p.ID)
			}
		}
		if m.Usage != "" {
			var u usageJSON
			if json.Unmarshal([]byte(m.Usage), &u) == nil {
				mj.Usage = &u
			}
		}
		if m.Attachments != "" {
			var atts []agent.Attachment
			if json.Unmarshal([]byte(m.Attachments), &atts) == nil {
				meta := make([]attachmentMeta, 0, len(atts))
				for _, a := range atts {
					meta = append(meta, attachmentMeta{Name: a.Name, MIME: a.MIME, Kind: a.Kind, Size: len(a.Content)})
				}
				mj.Attachments = meta
			}
		}
		out = append(out, mj)
	}
	if limit > 0 {
		writeJSON(w, http.StatusOK, map[string]any{"messages": out, "hasMore": hasMore})
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// handleMessageAttachment serves one stored attachment's raw content. Images
// are decoded from base64 and served with their MIME type so the chat UI can
// use the URL directly as an <img> source.
func (s *Server) handleMessageAttachment(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	msgID, err := strconv.ParseInt(r.PathValue("msgId"), 10, 64)
	if err != nil || msgID <= 0 {
		writeError(w, http.StatusBadRequest, "invalid message id")
		return
	}
	idx, err := strconv.Atoi(r.PathValue("idx"))
	if err != nil || idx < 0 {
		writeError(w, http.StatusBadRequest, "invalid attachment index")
		return
	}
	m, err := s.st.GetMessage(p.ID, msgID)
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "message not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	atts := agent.ParseAttachments(m.Attachments)
	if idx >= len(atts) {
		writeError(w, http.StatusNotFound, "attachment not found")
		return
	}
	a := atts[idx]
	w.Header().Set("Cache-Control", "private, max-age=3600")
	if a.Kind == "image" {
		data, err := base64.StdEncoding.DecodeString(a.Content)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "invalid image data")
			return
		}
		w.Header().Set("Content-Type", a.MIME)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(a.Content))
}

// handleGetTodos returns the project's agent-maintained todo list.
func (s *Server) handleGetTodos(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	todos, err := s.st.GetTodos(p.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"todos": todos})
}

// ---- chat (SSE agent loop) ----

func (s *Server) handleCompact(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	userID := s.currentUser(r).ID
	providerID := r.URL.Query().Get("providerId")
	sessionID := s.chatSessionID(p, r.URL.Query().Get("sessionId"))
	ctx, cancel := context.WithTimeout(r.Context(), compactTimeout)
	defer cancel()
	// On the pi path the durable transcript is the model's context, so the
	// summary has to be produced there. Compacting v1's store instead would
	// leave the sidecar's own view — the thing the model actually reads —
	// untouched. The UI ignores the response body, so the shape is free.
	if s.cfg.HarnessEnabled() {
		bridge, err := s.waitHarness(ctx)
		if err != nil {
			writeError(w, http.StatusServiceUnavailable, err.Error())
			return
		}
		// pi-durable mints the conversation id, so the session's stored id is the
		// only way to address it. No id means no turn has run on this session yet,
		// so there is nothing to summarise.
		conversationID, err := s.st.HarnessConversationID(p.ID, sessionID)
		if err != nil || conversationID == "" {
			writeJSON(w, http.StatusOK, map[string]any{"compacted": false})
			return
		}
		if err := bridge.Compact(ctx, conversationID); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"compacted": true})
		return
	}
	id, err := agent.CompactProject(ctx, s.st, p.ID, sessionID, s.llmClientFor(userID, providerID))
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"coveredMessageId": id})
}

// requireLLMKey validates the credentials a turn will use and writes the
// matching error response when they are missing, reporting whether the caller
// may continue. A provider id selects a saved provider record; without one the
// effective single-provider config is used. Every path that starts a turn must
// resolve credentials this way — otherwise a turn can run on a different key
// than the one the user just replaced, which looks like the replacement being
// ignored.
func (s *Server) requireLLMKey(w http.ResponseWriter, userID, providerID string) bool {
	if providerID == "" {
		if _, apiKey, _ := s.llmConfig(userID); apiKey == "" {
			writeError(w, http.StatusBadRequest, "no_api_key")
			return false
		}
		return true
	}
	prov := s.findLLMProvider(userID, providerID)
	if prov == nil {
		writeError(w, http.StatusBadRequest, "unknown_provider")
		return false
	}
	// A disabled provider stays saved (its key included) but may not serve a
	// turn: refuse loudly instead of silently falling back to another endpoint,
	// which would send the conversation somewhere the user did not pick.
	if prov.Disabled {
		writeError(w, http.StatusBadRequest, "The “"+prov.Name+"” provider is disabled — enable it in Settings → LLM & providers.")
		return false
	}
	if prov.APIKey == "" {
		writeError(w, http.StatusBadRequest, "no_api_key")
		return false
	}
	return true
}

func (s *Server) handleChat(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	userID := s.currentUser(r).ID
	var body struct {
		Message       string             `json:"message"`
		SessionID     string             `json:"sessionId"`
		Model         string             `json:"model"`
		ProviderID    string             `json:"providerId"`
		EditMessageID int64              `json:"editMessageId"`
		Thinking      string             `json:"thinking"`
		Attachments   []agent.Attachment `json:"attachments"`
		// Files the composer already uploaded when they were attached. The
		// request carries their ids, not their bytes.
		UploadIDs []string `json:"uploadIds"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxChatBody)
	if !decodeJSON(w, r, &body) {
		return
	}
	if len(body.UploadIDs) > 0 {
		ups, err := s.st.ListUploads(p.ID, body.UploadIDs)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		if len(ups) != len(body.UploadIDs) {
			writeError(w, http.StatusBadRequest, "one of the attached files is no longer available — attach it again")
			return
		}
		for _, u := range ups {
			body.Attachments = append(body.Attachments, agent.Attachment{
				Name: u.Name, MIME: u.MIME, Kind: u.Kind, Content: u.Content,
			})
		}
	}
	// A turn needs something to act on, but an attachment is enough: sending a
	// screenshot with no comment is a normal way to ask. The model still gets a
	// user message — the attachment parts carry it.
	if body.Message == "" && len(body.Attachments) == 0 {
		writeError(w, http.StatusBadRequest, "message is required")
		return
	}
	// /plan <instruction> runs this turn in plan mode: the agent investigates
	// with read-only tools and produces a plan, changing nothing. The prefix
	// stays in the transcript so retries re-enter plan mode too.
	plan, isPlan := planCommand(body.Message)
	if isPlan && plan == "" {
		writeError(w, http.StatusBadRequest, "tell the agent what to plan, e.g. /plan add authentication")
		return
	}
	if msg := validateAttachments(body.Attachments); msg != "" {
		writeError(w, http.StatusBadRequest, msg)
		return
	}
	// Scale any image to the inline limits once, before it is stored and before
	// either harness replays it, so an arbitrarily large upload becomes a bounded
	// attachment without the model or the database paying for the original size.
	body.Attachments = agent.NormalizeImageAttachments(body.Attachments)

	if !s.requireLLMKey(w, userID, body.ProviderID) {
		return
	}

	params := agent.ChatParams{
		Store:           s.st,
		Project:         p,
		Client:          s.llmClientFor(userID, body.ProviderID),
		Message:         body.Message,
		SessionID:       s.chatSessionID(p, body.SessionID),
		Attachments:     body.Attachments,
		Model:           body.Model,
		Vision:          s.modelSupportsImages(userID, body.ProviderID, body.Model),
		ReasoningEffort: body.Thinking,
		PlanMode:        isPlan,
		SoftTimeout:     s.cfg.TurnSoftTimeout,
		HardTimeout:     s.cfg.TurnHardTimeout,
		AutoPlan:        s.cfg.AutoPlan,
	}
	// Editing an existing user message rewinds the thread to it and re-runs
	// from the edited text: update its content, then run with LastUserID set so
	// history is truncated at it and the message is not re-added.
	if body.EditMessageID > 0 {
		if s.turns.get(p.ID, params.SessionID) != nil {
			writeError(w, http.StatusConflict, "run_active")
			return
		}
		msg, err := s.st.GetMessageInSession(p.ID, params.SessionID, body.EditMessageID)
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "message not found")
			return
		}
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		if msg.Role != "user" {
			writeError(w, http.StatusBadRequest, "can only edit a user message")
			return
		}
		if err := s.st.UpdateMessageContent(p.ID, msg.ID, body.Message); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		params.LastUserID = msg.ID
		params.SkipSnapshot = true
	}

	// Mid-run sends steer (consumed next round) or queue (a follow-up turn).
	q, started, queuedID, qerr := s.turns.beginOrQueue(p.ID, params.SessionID, body.Message, body.Attachments, userID, s.cfg.MaxConcurrentRunsPerUser)
	if qerr != nil {
		if errors.Is(qerr, errTooManyRuns) {
			writeError(w, http.StatusTooManyRequests, "too_many_runs")
			return
		}
		writeError(w, http.StatusInternalServerError, qerr.Error())
		return
	}
	// The turn (or the queued entry) now owns the files, so the pending upload
	// rows are no longer needed.
	if len(body.UploadIDs) > 0 {
		if err := s.st.DeleteUploads(p.ID, body.UploadIDs); err != nil {
			log.Printf("chat: delete uploads: %v", err)
		}
	}
	if !started {
		writeJSON(w, http.StatusAccepted, map[string]any{"queued": true, "id": queuedID})
		return
	}
	s.streamChatTurn(w, r, p, userID, params, q)
}

// handleTruncateMessages deletes every message after the given id — the
// "revert"/rewind action that cuts the thread back to a chosen point.
// id 0 deletes the whole thread (the chat's /clear command).
func (s *Server) handleTruncateMessages(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	var body struct {
		ID        int64  `json:"id"`
		SessionID string `json:"sessionId"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	if body.ID < 0 {
		writeError(w, http.StatusBadRequest, "id is required")
		return
	}
	sessionID := s.chatSessionID(p, body.SessionID)
	if s.turns.get(p.ID, sessionID) != nil {
		writeError(w, http.StatusConflict, "run_active")
		return
	}
	if err := s.st.DeleteMessagesAfter(p.ID, sessionID, body.ID); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleChatRetry(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	userID := s.currentUser(r).ID
	providerID := r.URL.Query().Get("providerId")
	if !s.requireLLMKey(w, userID, providerID) {
		return
	}
	sessionID := s.chatSessionID(p, r.URL.Query().Get("sessionId"))
	last, err := s.st.LastUserMessage(p.ID, sessionID)
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusBadRequest, "no_user_turn")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	// Re-run the last user turn. The client's currently selected model wins over
	// the one stored on the message: a retry is usually a reaction to whatever the
	// last attempt just did, so switching model and retrying has to actually
	// switch. An absent model keeps the stored one.
	model := r.URL.Query().Get("model")
	if model == "" {
		model = last.Model
	}
	_, isPlan := planCommand(last.Content)
	params := agent.ChatParams{
		Store:        s.st,
		Project:      p,
		Client:       s.llmClientFor(userID, providerID),
		Message:      last.Content,
		SessionID:    sessionID,
		Attachments:  agent.ParseAttachments(last.Attachments),
		Model:        model,
		LastUserID:   last.ID,
		Vision:       s.modelSupportsImages(userID, providerID, model),
		SkipSnapshot: true,
		PlanMode:     isPlan,
	}
	// A turn that failed mid-response (ran out of tokens, network error)
	// leaves a partial assistant message followed by the error row. Retrying
	// then continues from the partial instead of regenerating from scratch;
	// on success the partial and the continuation are folded into one message
	// and the error is dropped.
	if partialID := s.continuedPartial(p.ID, sessionID, last.ID); partialID > 0 {
		params.Message = ""
		params.LastUserID = 0
		params.ContinueFromID = partialID
	}
	q, started, _, qerr := s.turns.beginOrQueue(p.ID, sessionID, "", nil, userID, s.cfg.MaxConcurrentRunsPerUser)
	if qerr != nil {
		if errors.Is(qerr, errTooManyRuns) {
			writeError(w, http.StatusTooManyRequests, "too_many_runs")
			return
		}
		writeError(w, http.StatusInternalServerError, qerr.Error())
		return
	}
	if !started {
		writeError(w, http.StatusConflict, "run_active")
		return
	}
	s.streamChatTurn(w, r, p, userID, params, q)
}

// continuedPartial returns the id of the partial assistant reply to continue
// from when the conversation ends with [user, partial assistant, error] — the
// signature of a mid-response failure — and 0 otherwise.
func (s *Server) continuedPartial(projectID, sessionID string, userID int64) int64 {
	msgs, err := s.st.ListMessages(projectID, sessionID)
	if err != nil || len(msgs) < 3 {
		return 0
	}
	lastMsg := msgs[len(msgs)-1]
	prev := msgs[len(msgs)-2]
	if lastMsg.Role != "error" || prev.Role != "assistant" || prev.ID <= userID {
		return 0
	}
	if prev.Content == "" && prev.Reasoning == "" {
		return 0
	}
	return prev.ID
}

// planCommand extracts a plan-mode instruction from a message: "  /plan do X "
// → ("do X", true). "/planner" and friends don't match.
func planCommand(msg string) (string, bool) {
	trimmed := strings.TrimSpace(msg)
	rest, ok := strings.CutPrefix(trimmed, "/plan")
	if !ok {
		return "", false
	}
	if rest != "" && !strings.HasPrefix(rest, " ") && !strings.HasPrefix(rest, "\t") {
		return "", false
	}
	return strings.TrimSpace(rest), true
}

// streamChatTurn runs one chat turn and streams it as SSE: reasoning and text
// deltas, tool events, then a done event carrying usage. Messages queued onto
// the run while it executes become follow-up turns on the same stream.
func (s *Server) streamChatTurn(w http.ResponseWriter, r *http.Request, p *store.Project, userID string, params agent.ChatParams, q *turnQueue) {
	// The run's events also fan out to watch listeners (clients that returned
	// to a running chat), so they see the stream live instead of waiting for
	// the snapshot to change.
	hub := s.turns.hub(p.ID, params.SessionID)
	defer s.turns.end(p.ID, params.SessionID)
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	// The run is intentionally detached from the client connection: leaving
	// mid-generation (navigating away, backgrounding the app, closing the
	// tab) must not kill it, and it has no timeout — long generations run to
	// completion. The transcript is persisted either way; SSE writes to a
	// gone client simply fail and are ignored. The cancel function is
	// registered so the stop endpoint can still abort it explicitly.
	runID := store.NewID()
	rc := http.NewResponseController(w)
	// Dead-socket bookkeeping: one failed write stops all further writes for
	// this stream. The run itself keeps going, the hub keeps publishing.
	var writeDead atomic.Bool
	var emitMu sync.Mutex
	emit := func(ev agent.ChatEvent) {
		ev.TurnID = runID
		if hub != nil {
			hub.publish(ev)
		}
		b, err := json.Marshal(ev)
		if err != nil {
			return
		}
		// A detached background command reports its own completion through this
		// same writer, from its own goroutine, so frames are serialized.
		emitMu.Lock()
		defer emitMu.Unlock()
		if writeDead.Load() {
			return
		}
		// A dead connection with a full kernel buffer used to block this
		// write (inside the agent's turn loop) forever; with a deadline the
		// write fails in seconds and the run continues detached from the
		// socket.
		_ = rc.SetWriteDeadline(time.Now().Add(sseWriteDeadline))
		if _, err := fmt.Fprintf(w, "data: %s\n\n", b); err != nil {
			writeDead.Store(true)
			return
		}
		flusher.Flush()
	}
	// A turn can run for minutes inside one tool call, and a silent socket is
	// indistinguishable from a dead one: after a server restart the page kept
	// showing "running" with nothing on screen, because the browser had no way
	// to tell that the stream behind it was gone. An SSE comment every
	// sseHeartbeat gives the client something to measure silence against, and
	// keeps intermediaries from closing an idle connection.
	beatStop := make(chan struct{})
	beatStopped := make(chan struct{})
	// The heartbeat must be gone before the handler returns: the response
	// writer is not safe to touch once it has.
	defer func() {
		close(beatStop)
		<-beatStopped
	}()
	go func() {
		defer close(beatStopped)
		t := time.NewTicker(sseHeartbeat)
		defer t.Stop()
		for {
			select {
			case <-beatStop:
				return
			case <-t.C:
				emitMu.Lock()
				if writeDead.Load() {
					emitMu.Unlock()
					return
				}
				_ = rc.SetWriteDeadline(time.Now().Add(sseWriteDeadline))
				_, err := io.WriteString(w, ": ping\n\n")
				if err == nil {
					flusher.Flush()
				}
				emitMu.Unlock()
				if err != nil {
					// Proactively stop emitting event frames too: a write
					// that failed once in this window means the socket is
					// gone, and every later frame would just block on its
					// own deadline (counting against nothing).
					writeDead.Store(true)
					return
				}
			}
		}
	}()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s.turns.register(p.ID, params.SessionID, cancel)

	root, err := filepath.Abs(p.Path)
	if err != nil {
		emit(agent.ChatEvent{Type: "error", Error: err.Error()})
		return
	}
	// A new turn supersedes any question left pending by an earlier, dead run.
	if err := s.st.ClearPendingAsk(p.ID, params.SessionID); err != nil {
		emit(agent.ChatEvent{Type: "error", Error: err.Error()})
		return
	}
	// Sync MCP servers (cheap when already connected) and load enabled skills
	// into the system prompt before the turn starts.
	servers := s.mcpServers()
	mcpTools, _ := s.mcp.Sync(ctx, p.McpToggles)
	params.ExtraTools = mcpTools
	mcpAllowed := mcpAllowedMap(servers, p.McpToggles)
	params.SkillsPrompt = s.skillsSystemPrompt(p.SkillToggles)
	params.Skills = s.enabledSkillsForProject(p.SkillToggles)
	params.SkillsRoot = s.skillsRoot()
	// The project may name one of the user's prompts; that beats their account
	// default, which beats the legacy single override.
	params.SystemPrompt = s.systemPromptForProject(userID, p)
	params.ToonEnabled = s.toonEnabled(userID)
	params.DisabledTools = s.disabledTools(userID)
	allCredentials := s.credentialsFor(userID)
	for _, c := range allCredentials {
		sanitize.AddSecret(c.Value)
	}
	for _, c := range p.Credentials {
		sanitize.AddSecret(c.Value)
	}
	params.Credentials = credentials.Effective(allCredentials, p.CredentialToggles, p.Credentials)
	params.ApprovalMode = s.permissionMode(userID)
	params.WebSearchKey = s.langSearchKey(userID)
	params.SoftTimeout, params.HardTimeout = s.turnTimeouts(userID)
	params.MemoriesPrompt = s.memoryPrompt(p.ID, userID, params.Message)
	params.EmbedConfig = s.embedConfigFor(userID)
	// Memories written before an embedding provider was configured have no
	// vector, so they are only findable lexically until this catches up.
	s.backfillEmbeddings(p.ID, userID)
	params.PlanPrompt = s.planPrompt(p.ID)
	params.ContextBudget = s.cfg.ContextBudget
	params.ContextThreshold = s.contextThreshold(userID)
	params.Emit = emit
	params.Steer = q.steerDrain
	params.Requeue = func(m agent.SteerMessage) { q.add(m.Text, m.Attachments) }
	// Background commands are detached from the turn: while a turn is active,
	// persistence waits for the turn's pollBackground (after flushRound) or turn
	// exit so a job finishing mid-stream cannot take a SQLite ID ahead of the
	// assistant text already on screen. If the turn has already ended when the
	// job finishes, BackgroundNotify persists it immediately.
	params.Background = s.background
	var bgMu sync.Mutex
	turnRunning := true
	defer func() {
		bgMu.Lock()
		turnRunning = false
		for _, j := range s.background.Completed(params.SessionID) {
			if j.MsgID != 0 {
				continue
			}
			text := j.Text
			if text == "" {
				text = agent.BackgroundResultText(j)
			}
			if msgID, err := s.st.AddInjectedMessage(p.ID, params.SessionID, text, agent.BackgroundToolJSON, params.Client.Model, ""); err == nil {
				j.Text = text
				j.MsgID = msgID
			}
		}
		bgMu.Unlock()
	}()
	params.BackgroundNotify = func(job *agent.BackgroundJob) {
		text := agent.BackgroundResultText(job)
		job.Text = text
		bgMu.Lock()
		if !turnRunning {
			// Stored as a user row with tool_json='"background"' (a JSON string) so
			// the frontend can tell finished background commands apart from real user
			// messages and render them distinctively (they are not the user
			// speaking). The marker must stay valid JSON — the API sends tool_json
			// to the browser as json.RawMessage, and a non-JSON marker made the whole
			// message list fail to encode.
			if msgID, err := s.st.AddInjectedMessage(p.ID, params.SessionID, text, agent.BackgroundToolJSON, params.Client.Model, ""); err == nil {
				job.MsgID = msgID
			}
		}
		bgMu.Unlock()
		// The command runs detached from the turn, so this is the only signal
		// that it stopped. Without it the running badge keeps counting a job
		// that already finished, while the tasks modal — which asks the server
		// what is actually running — shows nothing.
		emit(agent.ChatEvent{Type: "background_done", Text: job.ID})
	}
	params.PollBackground = func() []agent.BackgroundResult {
		var out []agent.BackgroundResult
		for _, j := range s.background.Completed(params.SessionID) {
			out = append(out, agent.BackgroundResult{ID: j.ID, Text: j.Text, MessageID: j.MsgID})
		}
		return out
	}
	params.Exec = &agent.Executor{
		Root:           root,
		ProjectID:      p.ID,
		PreviewCommand: p.PreviewCommand,
		Previews:       s.previews,
		PreviewURL: func() string {
			if pv := s.previews.Get(p.ID); pv != nil {
				return pv.URL
			}
			return ""
		},
		Store:         s.st,
		MCP:           s.mcp,
		MCPAllowed:    mcpAllowed,
		GithubToken:   s.githubToken(userID),
		Credentials:   params.Credentials,
		WebSearchKey:  params.WebSearchKey,
		EmbedConfig:   params.EmbedConfig,
		Perm:          &turnPerm{s: s, emit: emit, userID: userID},
		DisabledTools: params.DisabledTools,
		OnTodos: func(t []store.Todo) {
			emit(agent.ChatEvent{Type: "todos", Todos: t})
		},
		OnMemories: func(mems []store.Memory) {
			emit(agent.ChatEvent{Type: "memories", Memories: mems})
		},
		OnFileChange: func() { s.previews.TouchRevision(p.ID) },
		OnProjectRename: func(name string) {
			emit(agent.ChatEvent{Type: "project_renamed", Text: name})
		},
		OnSessionRename: func(name string) {
			emit(agent.ChatEvent{Type: "session_renamed", Text: name})
		},
		OnAsk:           s.turnAsk(p.ID, params.SessionID, emit),
		CreateExtension: s.createExtension,
		CreateSkill:     s.createSkill,
		ListExtensions:  s.listExtensions,
		Vercel:          s.agentVercelTools(p, userID),
		RenderPage: func(ctx context.Context, url string) (string, error) {
			return screenshot.RenderText(ctx, url)
		},
	}
	if params.Vision {
		params.Exec.Screenshot = func(ctx context.Context, path string) ([]byte, error) {
			return s.capturePreview(ctx, p, path)
		}
	}
	for {
		var turn *agent.TurnResult
		var err error
		if s.cfg.HarnessEnabled() {
			turn, err = s.runHarnessTurn(ctx, p, params, emit)
		} else {
			turn, err = agent.RunChat(ctx, params)
		}
		if err != nil {
			// Persist the failure so anyone returning to the chat sees what
			// happened (the SSE stream may be long gone by then). Explicit
			// cancellations (stop button, shutdown) are not errors worth
			// keeping.
			var errorMessageID int64
			if !errors.Is(err, context.Canceled) {
				errorMessageID, _ = s.st.AddMessage(p.ID, params.SessionID, "error", err.Error(), "", params.Client.Model, "", "", "")
			}
			// A canceled turn is not worth a push (the user pressed stop), but a real
			// failure is exactly what they want to hear about.
			if !errors.Is(err, context.Canceled) {
				s.notifyTurnPush(userID, p.ID, params.SessionID, p.Name, err)
			}
			emit(agent.ChatEvent{Type: "error", Error: err.Error(), MessageID: errorMessageID})
			return
		}
		// A continued turn (resumed from a mid-response failure) is folded
		// back into the partial it continued from: the continuation and the
		// error row disappear, and the partial becomes the full reply.
		if params.ContinueFromID > 0 {
			if mergedID, err := s.st.MergeContinuedTurn(p.ID, params.SessionID, params.ContinueFromID); err == nil {
				params.ContinueFromID = 0
				params.LastUserID = mergedID
				params.SkipSnapshot = true
			}
		}
		// Snapshot each finished turn as a git commit when the project is
		// repo-backed, so time-travel always has a checkpoint to return to,
		// and stamp that hash onto the turn's user message so the chat
		// history links to the exact revision it produced.
		if !params.SkipSnapshot {
			if committed, _ := gitops.CommitIfRepo(root, params.Message, ""); committed {
				if hash, err := gitops.HeadCommit(root); err == nil && hash != "" {
					if msgID, lerr := s.st.LatestUserMessageID(p.ID, params.SessionID); lerr == nil && msgID > 0 {
						_ = s.st.SetMessageCheckpoint(msgID, hash)
					}
				}
			}
			// Auto-push: per-project toggle, defaults to the user's global
			// "auto_push_default" at creation. Pushing is async so it never
			// delays the done event; the local commit already happened.
			if p.AutoPush && p.RepoURL != "" {
				token := s.githubToken(userID)
				if token != "" {
					go func(path, tok string) {
						_ = gitops.Push(path, tok)
					}(root, token)
				}
			}
		}
		// Queued messages (a message sent while the turn ran, an unconsumed steer)
		// become follow-up turns below, so this turn is not the end of the run. The
		// notification and the client's "done" must both wait for the turn that
		// really ends it — a "turn finished" alert for a chat that keeps working
		// sends the user to a session that is still running.
		more := q.remaining() > 0
		// Reach the phone even when iOS has suspended the app: the page's own
		// notification can only fire while its JavaScript is still running.
		if !more {
			s.notifyTurnPush(userID, p.ID, params.SessionID, p.Name, nil)
		}
		done := agent.ChatEvent{Type: "done", Usage: turn.Usage, More: more}
		if !more {
			// The browser's notification de-dup key must be the durable row id,
			// not its synthetic live-stream key, or a reconnect notifies again.
			if last, err := s.st.SessionLastMessageID(p.ID, params.SessionID); err == nil {
				done.MessageID = last
			}
		}
		emit(done)

		// Remembering is not something the user should have to ask for: with
		// capture on, the model reads back its own turn and keeps what will still
		// matter later. It runs after the done event and off the request, so
		// nobody waits on the extra model call. Arguments are copied out rather
		// than the params struct being shared, because the next iteration of this
		// loop reuses it while the capture is still running.
		if s.memoryAutoCapture(userID) {
			go s.captureMemories(p.ID, params.SessionID, params.LastUserID, params.Exec.EmbedConfig, userID)
		}

		// Messages queued during the run become follow-up turns in order, one
		// per message; anything left drains next iteration. Unconsumed steers
		// come first. A message being edited (held) is skipped by the drain;
		// the run waits for the edit to finish instead of ending.
		msgs, ok := waitForQueued(ctx, q)
		if !ok {
			return
		}
		for _, extra := range msgs[1:] {
			q.add(extra.Text, extra.Attachments)
		}
		m := msgs[0]
		msgID, err := s.st.AddUserMessage(p.ID, params.SessionID, m.Text, params.Client.Model, agent.MarshalAttachments(m.Attachments))
		if err != nil {
			emit(agent.ChatEvent{Type: "error", Error: err.Error()})
			return
		}
		emit(agent.ChatEvent{Type: "injected_message", MessageID: msgID, Text: m.Text, Attachments: agent.AttachmentMetas(m.Attachments)})
		params.Message = m.Text
		params.Attachments = m.Attachments
		params.LastUserID = msgID
		params.SkipSnapshot = false
	}
}

// waitForQueued takes the next follow-up batch. If every remaining row is
// held for editing, it waits for the editor and then drains again: continuing
// the outer turn loop without this second drain re-runs the previous prompt.
func waitForQueued(ctx context.Context, q *turnQueue) ([]queuedMsg, bool) {
	msgs := q.drain()
	if len(msgs) > 0 || q.heldCount() == 0 {
		return msgs, len(msgs) > 0
	}
	waiter := time.NewTicker(250 * time.Millisecond)
	defer waiter.Stop()
	for q.heldCount() > 0 {
		select {
		case <-ctx.Done():
			return nil, false
		case <-waiter.C:
		}
	}
	msgs = q.drain()
	return msgs, len(msgs) > 0
}

// handleChatWatch attaches the caller to a running turn's live SSE stream.
// The hub replays its event history first (same events a client that stayed
// on the page received — deltas, reasoning, tool calls, side effects), then
// streams live events until the run ends.
func (s *Server) handleChatWatch(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	hub := s.turns.hub(p.ID, s.chatSessionID(p, r.URL.Query().Get("sessionId")))
	if hub == nil {
		// Nothing running — the stream simply ends.
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	ch, release, replayed := hub.subscribe()
	defer release()
	// Same deadline discipline as a turn's own stream: a watcher that stopped
	// reading must fail the write instead of blocking the loop until the hub
	// evicts this subscriber.
	rcWatch := http.NewResponseController(w)
	_ = rcWatch.SetWriteDeadline(time.Now().Add(sseWriteDeadline))
	// A marker ahead of the buffered replay tells the client how many of the
	// frames it is about to read are the replay (the channel holds exactly
	// `replayed` events before the live ones). Watching a turn from the
	// middle used to mean re-reading a run the transcript already shows,
	// keeping duplicate rows until the run finally finished — the count lets
	// the client converge on the store right after the replay instead.
	if b, err := json.Marshal(map[string]any{"type": "replay_count", "count": replayed}); err == nil {
		fmt.Fprintf(w, "data: %s\n\n", b)
		flusher.Flush()
	}
	// Same heartbeat as a turn's own stream: a watcher that hears nothing for
	// half a minute knows the connection died rather than the run being slow.
	beat := time.NewTicker(sseHeartbeat)
	defer beat.Stop()
	for {
		select {
		case ev, ok := <-ch:
			if !ok {
				return
			}
			b, err := json.Marshal(ev)
			if err != nil {
				continue
			}
			_ = rcWatch.SetWriteDeadline(time.Now().Add(sseWriteDeadline))
			if _, err := fmt.Fprintf(w, "data: %s\n\n", b); err != nil {
				return
			}
			flusher.Flush()
		case <-beat.C:
			_ = rcWatch.SetWriteDeadline(time.Now().Add(sseWriteDeadline))
			if _, err := io.WriteString(w, ": ping\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

// handleChatStatus reports whether a run is active for the session.
func (s *Server) handleChatStatus(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	sessionID := s.chatSessionID(p, r.URL.Query().Get("sessionId"))
	body := map[string]any{"running": s.turns.running(p.ID, sessionID)}
	// lastMessageId lets the client skip a transcript reload when nothing was
	// written while the app was in the background — a needless reload is what
	// made a quick app switch flash the whole chat.
	if last, err := s.st.SessionLastMessageID(p.ID, sessionID); err == nil {
		body["lastMessageId"] = last
	}
	writeJSON(w, http.StatusOK, body)
}

// handleChatStop aborts the project's active run, if any. Runs are detached
// from their client connection, so the client-side stream abort alone no
// longer stops them — the stop button calls this endpoint.
func (s *Server) handleChatStop(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	sessionID := s.chatSessionID(p, r.URL.Query().Get("sessionId"))
	_ = s.turns.cancelRun(p.ID, sessionID)
	// Kill detached commands started by this session too, so a stop leaves no
	// orphaned builds or servers behind.
	if s.background != nil {
		s.background.CancelSession(sessionID)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleContextUsage reports the context fill of the project's chat: tokens
// used vs the budget, plus the compaction threshold.
//
// Used is the newest assistant message's provider-reported context — the size
// of the last request the provider actually saw — plus an estimate of whatever
// was appended since. The byte-based estimate of the stored history is only the
// fallback for a session with no usage yet: it cannot see the system prompt or
// the tool definitions, and on the durable-harness path it also cannot see that
// pi-durable folded older entries into a summary, so counting every stored row
// reports a fill the provider never saw.
func (s *Server) handleContextUsage(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	sessionID := s.chatSessionID(p, r.URL.Query().Get("sessionId"))
	stored, err := s.st.ListMessages(p.ID, sessionID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	var coveredID int64
	if snap, err := s.st.GetCompactionSnapshot(p.ID, sessionID); err == nil {
		coveredID = snap.CoveredMessageID
	}
	msgs := make([]llm.Message, 0, len(stored))
	// The final round's real prompt size, from the newest assistant message
	// that recorded one — the provider-reported context fill, which the
	// byte-based estimate below can't see (system prompt, tool definitions,
	// TOON re-encoding) and so tends to understate.
	var lastCtx int64
	// Index in msgs of the message that recorded lastCtx, so the tokens appended
	// after that request can be estimated on top of it.
	var lastCtxIdx int
	for _, m := range stored {
		if m.ID <= coveredID {
			continue
		}
		switch m.Role {
		case "user":
			msgs = append(msgs, llm.Message{Role: "user", Content: m.Content})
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
			if m.Usage != "" {
				var u struct {
					Context int64 `json:"context"`
				}
				if json.Unmarshal([]byte(m.Usage), &u) == nil && u.Context > 0 {
					lastCtx = u.Context
					lastCtxIdx = len(msgs)
				}
			}
			msgs = append(msgs, msg)
		case "tool":
			msg := llm.Message{Role: "tool", Content: m.Content}
			var tj struct {
				ToolCallID string `json:"tool_call_id"`
				Name       string `json:"name"`
			}
			if json.Unmarshal([]byte(m.ToolJSON), &tj) == nil {
				msg.ToolCallID = tj.ToolCallID
				msg.Name = tj.Name
			}
			msgs = append(msgs, msg)
		}
	}
	budget := s.cfg.ContextBudget
	if budget <= 0 {
		budget = 12000
	}
	userID := s.currentUser(r).ID
	// When the caller names a model, prefer its context window: the models.dev
	// catalog first, then the provider's own /models endpoint, then the fixed
	// server budget.
	if model := r.URL.Query().Get("model"); model != "" {
		baseURL, _, _ := s.llmConfig(userID)
		if pid := r.URL.Query().Get("providerId"); pid != "" {
			if p := s.findLLMProvider(userID, pid); p != nil {
				baseURL = p.BaseURL
			}
		}
		if n := s.catalogModelContext(baseURL, model); n > 0 {
			budget = n
		} else if n := s.piModelContext(model); n > 0 {
			// pi's catalog knows models v1's does not (deepseek-v4.1-flash, for
			// one) and costs nothing to consult, so it is tried before the
			// provider request.
			budget = n
		} else {
			_, apiKey, _ := s.llmConfig(userID)
			if pid := r.URL.Query().Get("providerId"); pid != "" {
				if p := s.findLLMProvider(userID, pid); p != nil {
					apiKey = p.APIKey
				}
			}
			ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
			defer cancel()
			if n := llm.ModelContextLength(ctx, baseURL, apiKey, model); n > 0 {
				budget = n
			}
		}
	}
	threshold := s.contextThreshold(userID)
	var used int
	if lastCtx > 0 {
		used = int(lastCtx) + agent.EstimateTokens(msgs[lastCtxIdx+1:])
	} else {
		used = agent.EstimateTokens(msgs)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"used":      used,
		"budget":    budget,
		"threshold": int(float64(budget) * threshold),
	})
}

// catalogModelContext looks up a model's context window in the provider
// catalog: first among providers sharing the base URL, then any catalog entry
// with the same model id. The id matches by bare or namespaced spelling
// ("/kimi-k3" against "moonshotai/kimi-k3"), because a provider's own /models
// output and the saved selection carry the bare form.
func (s *Server) catalogModelContext(baseURL, model string) int {
	cat := s.providerCatalog()
	if cat == nil {
		return 0
	}
	var fallback int
	for _, p := range cat.Providers {
		for _, m := range p.Models {
			if !modelMatchesID(m.ID, model) || m.Context <= 0 {
				continue
			}
			if p.BaseURL == baseURL {
				return m.Context
			}
			if fallback == 0 {
				fallback = m.Context
			}
		}
	}
	return fallback
}

// capturePreview ensures the project's preview is running and screenshots it.
// Node previews are reached directly on their dev-server port (the v1 proxy
// requires a session when auth is on); static previews go through the proxy,
// which needs auth disabled.
func (s *Server) capturePreview(ctx context.Context, p *store.Project, path string) ([]byte, error) {
	rel, err := s.previews.Start(p.ID, p.Path, p.PreviewCommand)
	if err != nil {
		return nil, err
	}
	base := s.previews.DirectURL(p.ID)
	if base == "" {
		base = fmt.Sprintf("http://127.0.0.1:%d%s", s.cfg.Port, rel)
	}
	if path != "" && path != "/" {
		base = strings.TrimSuffix(base, "/") + "/" + strings.TrimPrefix(path, "/")
	}
	return screenshot.Capture(ctx, base)
}

// modelSupportsImages reports whether the given model reads images — it gates
// the screenshot_app tool and the visual-verification note in the prompt.
//
// The answer comes from the provider catalog, but an id it does not know must
// not read as "text-only". A configured provider's picker list is its live
// /models output, which publishes no modalities, and the composer accepts a
// hand-typed id; the model in play is therefore often one models.dev has not
// indexed yet (or has not re-indexed since it gained image input). Hiding the
// tool for those is the wrong default: attachments never consulted this flag,
// so the model could already see a pasted screenshot while being told it had no
// vision tool. An unknown id is treated as capable and the provider decides.
//
// A catalog id may be namespaced ("moonshotai/kimi-k3") while the endpoint and
// the saved selection use the bare form ("kimi-k3"), so either spelling names
// the same model.
func (s *Server) modelSupportsImages(userID, providerID, model string) bool {
	if model == "" {
		if p := s.findLLMProvider(userID, providerID); p != nil {
			model = p.Model
		} else {
			_, _, model = s.llmConfig(userID)
		}
	}
	if model == "" {
		return false
	}
	cat := s.providerCatalog()
	if cat == nil {
		return true
	}
	known, vision := catalogVision(cat, providerID, model)
	if !known && providerID != "" {
		// The provider is not a catalog entry — a user-added provider carries its
		// own id — so the model's capability still comes from any catalog entry
		// naming it.
		known, vision = catalogVision(cat, "", model)
	}
	if !known {
		return true
	}
	return vision
}

// catalogVision reports whether the catalog knows the model (restricted to
// providerID when set) and whether any matching entry reads images.
func catalogVision(cat *llm.Catalog, providerID, model string) (known, vision bool) {
	for _, prov := range cat.Providers {
		if providerID != "" && prov.ID != providerID {
			continue
		}
		for _, m := range prov.Models {
			if !modelMatchesID(m.ID, model) {
				continue
			}
			known = true
			if m.ImageInput {
				vision = true
			}
		}
	}
	return known, vision
}

// modelMatchesID reports whether a catalog id names the given model, accepting
// the namespaced and bare spellings as the same model.
func modelMatchesID(catalogID, model string) bool {
	return catalogID == model || strings.HasSuffix(catalogID, "/"+model)
}

// ---- preview control ----

func (s *Server) handlePreviewStatus(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	running, url, logs := s.previews.Status(p.ID)
	writeJSON(w, http.StatusOK, map[string]any{
		"running":  running,
		"url":      url,
		"logs":     logs,
		"revision": s.previews.Revision(p.ID),
	})
}

func (s *Server) handlePreviewStart(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	url, err := s.previews.Start(p.ID, p.Path, p.PreviewCommand)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"url": url})
}

func (s *Server) handlePreviewStop(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	s.previews.Stop(p.ID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// ---- terminal ----

func (s *Server) handleTerminal(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	s.terminals.ServeWS(w, r, p.ID, p.Path)
}
