package server

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"

	"v1/internal/agent"
	"v1/internal/store"
)

// keyPrompts holds a user's library of named system prompts as a JSON array;
// keyActivePromptId names the one their new projects and chats use by default.
// A project can name its own (projects.prompt_id), which wins over the account
// default and leaves the library itself untouched — that is the per-project
// override.
const (
	keyPrompts        = "system_prompts"
	keyActivePromptID = "active_prompt_id"
)

// systemPrompt is one entry of the library.
type systemPrompt struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Content string `json:"content"`
}

// promptsFor reads the library a user has stored, in order.
func (s *Server) promptsFor(userID string) []systemPrompt {
	raw, ok := s.userSetting(userID, keyPrompts)
	if !ok || strings.TrimSpace(raw) == "" {
		return nil
	}
	var prompts []systemPrompt
	if err := json.Unmarshal([]byte(raw), &prompts); err != nil {
		return nil
	}
	out := make([]systemPrompt, 0, len(prompts))
	for _, p := range prompts {
		if p.ID == "" || strings.TrimSpace(p.Content) == "" {
			continue
		}
		if strings.TrimSpace(p.Name) == "" {
			p.Name = p.ID
		}
		out = append(out, p)
	}
	return out
}

// promptByID finds a library entry.
func (s *Server) promptByID(userID, id string) (systemPrompt, bool) {
	for _, p := range s.promptsFor(userID) {
		if p.ID == id {
			return p, true
		}
	}
	return systemPrompt{}, false
}

// systemPromptForProject resolves the prompt a turn actually runs, most
// specific first: the project's own choice, then the account's active prompt,
// then the legacy single override, then V1_SYSTEM_PROMPT, then "". An empty
// result means the built-in base prompt (see agent.BuildSystemPrompt).
//
// A project pointing at a prompt that no longer exists falls back rather than
// failing the turn: deleting a prompt must not brick the chats using it.
func (s *Server) systemPromptForProject(userID string, project *store.Project) string {
	if project != nil && project.PromptID != "" {
		if p, ok := s.promptByID(userID, project.PromptID); ok {
			return p.Content
		}
	}
	if active, ok := s.userSetting(userID, keyActivePromptID); ok && active != "" {
		if p, ok := s.promptByID(userID, active); ok {
			return p.Content
		}
	}
	return s.systemPromptFor(userID)
}

// defaultSystemPrompt is the fallback entry's built-in value: V1_SYSTEM_PROMPT
// when set, else the compiled-in base prompt. Editing the entry stores an
// override; resetting it clears that override back to this.
func (s *Server) defaultSystemPrompt() string {
	if strings.TrimSpace(s.cfg.SystemPrompt) != "" {
		return s.cfg.SystemPrompt
	}
	return agent.SystemPrompt()
}

// handleGetPrompts lists the user's prompts and their active choice. The
// contents travel with the list: a prompt is a few KB of text, and the editor
// needs every one of them to render.
//
// The default/fallback prompt (the one used when no named prompt is default)
// rides along as `fallback` (the user's override, "" when untouched) and
// `default` (the built-in value a reset returns to), so the settings list can
// show it as one item beside the named prompts and edit it in the same modal.
func (s *Server) handleGetPrompts(w http.ResponseWriter, r *http.Request) {
	user := s.currentUser(r)
	active, _ := s.userSetting(user.ID, keyActivePromptID)
	fallback, _ := s.userSetting(user.ID, keySystemPrompt)
	writeJSON(w, http.StatusOK, map[string]any{
		"prompts":  s.promptsFor(user.ID),
		"activeId": active,
		"fallback": fallback,
		"default":  s.defaultSystemPrompt(),
		// What an un-overridden project runs today (the active prompt, else the
		// fallback, else the built-in base), so the UI can say so.
		"effective": s.effectiveSystemPrompt(user.ID),
	})
}

// handleSavePrompts replaces the library wholesale, the way the extensions
// settings do. Ids, names and contents are normalized; an unknown active id is
// cleared instead of being kept as a dangling reference.
func (s *Server) handleSavePrompts(w http.ResponseWriter, r *http.Request) {
	user := s.currentUser(r)
	var body struct {
		Prompts  []systemPrompt `json:"prompts"`
		ActiveID string         `json:"activeId"`
		// nil leaves the fallback untouched (an older client that does not know
		// about it); "" resets it to the built-in default.
		Fallback *string `json:"fallback"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	clean := normalizePrompts(body.Prompts)
	active := strings.TrimSpace(body.ActiveID)
	if active != "" && !hasPrompt(clean, active) {
		active = ""
	}
	raw, err := json.Marshal(clean)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if err := s.st.SetUserSetting(user.ID, keyPrompts, string(raw)); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if active == "" {
		if err := s.st.DeleteUserSetting(user.ID, keyActivePromptID); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
	} else if err := s.st.SetUserSetting(user.ID, keyActivePromptID, active); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	fallback, _ := s.userSetting(user.ID, keySystemPrompt)
	if body.Fallback != nil {
		fallback = strings.TrimSpace(*body.Fallback)
		if fallback == "" {
			if err := s.st.DeleteUserSetting(user.ID, keySystemPrompt); err != nil {
				writeError(w, http.StatusInternalServerError, err.Error())
				return
			}
		} else if err := s.st.SetUserSetting(user.ID, keySystemPrompt, fallback); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"prompts": clean, "activeId": active, "fallback": fallback})
}

// normalizePrompts cleans a submitted library: ids generated for prompts saved
// without one, duplicate ids and empty bodies dropped, names and bodies trimmed.
func normalizePrompts(prompts []systemPrompt) []systemPrompt {
	seen := map[string]bool{}
	clean := make([]systemPrompt, 0, len(prompts))
	for _, p := range prompts {
		content := strings.TrimSpace(p.Content)
		if content == "" {
			continue
		}
		id := strings.TrimSpace(p.ID)
		if id == "" {
			id = promptSlug(p.Name, len(clean)+1)
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		name := strings.TrimSpace(p.Name)
		if name == "" {
			name = id
		}
		clean = append(clean, systemPrompt{ID: id, Name: name, Content: content})
	}
	return clean
}

func hasPrompt(prompts []systemPrompt, id string) bool {
	for _, p := range prompts {
		if p.ID == id {
			return true
		}
	}
	return false
}

// promptSlug builds a stable id for a prompt saved without one. The index keeps
// two prompts of the same name apart.
func promptSlug(name string, index int) string {
	var b strings.Builder
	for _, r := range strings.ToLower(name) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		case r == ' ' || r == '-' || r == '_':
			b.WriteRune('-')
		}
	}
	id := strings.Trim(b.String(), "-")
	if id == "" {
		id = "prompt"
	}
	if index > 1 {
		id += "-" + strconv.Itoa(index)
	}
	return id
}
