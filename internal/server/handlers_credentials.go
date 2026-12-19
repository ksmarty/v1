package server

import (
	"net/http"
	"strings"

	"v1/internal/credentials"
	"v1/internal/sanitize"
	"v1/internal/store"
)

// keyCredentials holds a user's global credential library as a JSON array in
// user_settings. Values live here; they are injected into agent commands as
// environment variables, never into model prompts or tool results.
const keyCredentials = "credentials"

// credentialsFor reads a user's global credential library and teaches the
// redactor the values, so a command that prints one cannot carry it into a
// transcript or a provider request.
func (s *Server) credentialsFor(userID string) []credentials.Credential {
	raw, ok := s.userSetting(userID, keyCredentials)
	if !ok {
		return nil
	}
	list := credentials.Normalize(credentials.Parse(raw))
	if list == nil {
		return []credentials.Credential{}
	}
	for _, c := range list {
		sanitize.AddSecret(c.Value)
	}
	return list
}

func (s *Server) handleGetCredentials(w http.ResponseWriter, r *http.Request) {
	user := s.currentUser(r)
	list := s.credentialsFor(user.ID)
	if list == nil {
		list = []credentials.Credential{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"credentials": list})
}

func (s *Server) handleSaveCredentials(w http.ResponseWriter, r *http.Request) {
	user := s.currentUser(r)
	var body struct {
		Credentials []credentials.Credential `json:"credentials"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	clean := credentials.Normalize(body.Credentials)
	if clean == nil {
		clean = []credentials.Credential{}
	}
	raw, err := credentials.Encode(clean)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if err := s.st.SetUserSetting(user.ID, keyCredentials, raw); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	for _, c := range clean {
		sanitize.AddSecret(c.Value)
	}
	writeJSON(w, http.StatusOK, map[string]any{"credentials": clean})
}

func (s *Server) handleGetProjectCredentials(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	user := s.currentUser(r)
	all := s.credentialsFor(user.ID)
	for _, c := range p.Credentials {
		sanitize.AddSecret(c.Value)
	}
	writeJSON(w, http.StatusOK, map[string]any{"credentials": projectCredentialJSON(all, p)})
}

func (s *Server) handleSaveProjectCredentials(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	user := s.currentUser(r)
	var body struct {
		Toggles     map[string]bool           `json:"toggles"`
		Credentials *[]credentials.Credential `json:"credentials"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	all := s.credentialsFor(user.ID)

	if body.Credentials != nil {
		existing := make(map[string]credentials.Credential, len(p.Credentials))
		for _, c := range p.Credentials {
			existing[c.ID] = c
		}
		prepared := make([]credentials.Credential, len(*body.Credentials))
		for i, c := range *body.Credentials {
			if strings.TrimSpace(c.Value) == "" {
				if old, ok := existing[strings.TrimSpace(c.ID)]; ok {
					c.Value = old.Value
				}
			}
			prepared[i] = c
		}
		clean := credentials.NormalizeProject(prepared)
		if clean == nil {
			clean = []credentials.Credential{}
		}
		if err := s.st.UpdateProjectCredentials(p.ID, clean); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		p.Credentials = clean
		for _, c := range clean {
			sanitize.AddSecret(c.Value)
		}
	}

	if body.Toggles != nil {
		auto := make(map[string]bool, len(all))
		for _, c := range all {
			auto[c.ID] = c.AutoEnabled
		}
		toggles := make(map[string]bool, len(body.Toggles))
		for rawID, on := range body.Toggles {
			id := strings.TrimSpace(rawID)
			def, ok := auto[id]
			if !ok || on == def {
				// Matching the global default is not an override: omitting it
				// lets a later auto-enable change still reach this project.
				continue
			}
			toggles[id] = on
		}
		if err := s.st.UpdateProjectCredentialToggles(p.ID, toggles); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		p.CredentialToggles = toggles
	}
	writeJSON(w, http.StatusOK, map[string]any{"credentials": projectCredentialJSON(all, p)})
}

// projectCredentialJSON reports each credential's metadata and whether it is
// enabled in this project, without ever sending its value. Global credentials
// that the user can toggle come first, followed by project-scoped ones.
func projectCredentialJSON(all []credentials.Credential, p *store.Project) []map[string]any {
	out := make([]map[string]any, 0, len(all)+len(p.Credentials))
	for _, c := range all {
		on := c.AutoEnabled
		if v, ok := p.CredentialToggles[c.ID]; ok {
			on = v
		}
		out = append(out, map[string]any{
			"id":          c.ID,
			"name":        c.Name,
			"env":         c.Env,
			"autoEnabled": c.AutoEnabled,
			"enabled":     on,
			"project":     false,
		})
	}
	for _, c := range p.Credentials {
		out = append(out, map[string]any{
			"id":          c.ID,
			"name":        c.Name,
			"env":         c.Env,
			"autoEnabled": false,
			"enabled":     !c.Disabled,
			"project":     true,
		})
	}
	return out
}
