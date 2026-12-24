package server

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"v1/internal/extensions"
	"v1/internal/gitops"
	"v1/internal/skills"
)

// ---- installed skills (skillsmp) ----

// skillsRoot is the directory where installed skills live.
func (s *Server) skillsRoot() string {
	return filepath.Join(s.cfg.DataDir, "skills")
}

// installedSkills returns the persisted list of installed skills.
func (s *Server) installedSkills() []skills.Skill {
	v, ok, _ := s.st.GetSetting(keySkills)
	if !ok || v == "" {
		return nil
	}
	var out []skills.Skill
	if err := json.Unmarshal([]byte(v), &out); err != nil {
		return nil
	}
	return out
}

func (s *Server) saveSkills(list []skills.Skill) error {
	if list == nil {
		list = []skills.Skill{}
	}
	raw, err := json.Marshal(list)
	if err != nil {
		return err
	}
	return s.st.SetSetting(keySkills, string(raw))
}

// skillsSystemPrompt renders the compact skill catalog for a project, taking
// its per-skill enable overrides into account. The agent loads a skill's full
// instructions on demand with use_skill.
func (s *Server) skillsSystemPrompt(toggles map[string]bool) string {
	return skills.CatalogPrompt(s.installedSkills(), toggles)
}

// enabledSkillsForProject returns the installed skills available in one
// project, with the project's overrides beating each skill's global default.
func (s *Server) enabledSkillsForProject(toggles map[string]bool) []skills.Skill {
	return skills.Enabled(s.installedSkills(), toggles)
}

// handleGetProjectSkills lists installed skills with their effective enabled
// state for this project.
func (s *Server) handleGetProjectSkills(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"skills": projectSkillJSON(s.installedSkills(), p.SkillToggles)})
}

// handleSaveProjectSkills stores per-project overrides of the global skill
// defaults. Only overrides differing from the default are persisted, so a
// later global toggle still reaches this project.
func (s *Server) handleSaveProjectSkills(w http.ResponseWriter, r *http.Request) {
	p := s.projectOr404(w, r)
	if p == nil {
		return
	}
	var body struct {
		Toggles map[string]bool `json:"toggles"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	installed := s.installedSkills()
	byID := make(map[string]skills.Skill, len(installed)*2)
	for _, sk := range installed {
		if sk.ID != "" {
			byID[sk.ID] = sk
		}
		if sk.Dir != "" {
			byID[sk.Dir] = sk
		}
	}
	clean := make(map[string]bool, len(body.Toggles))
	for rawID, on := range body.Toggles {
		id := strings.TrimSpace(rawID)
		sk, ok := byID[id]
		if !ok || on == sk.Enabled {
			continue
		}
		clean[skillKey(sk)] = on
	}
	if err := s.st.UpdateProjectSkillToggles(p.ID, clean); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	p.SkillToggles = clean
	writeJSON(w, http.StatusOK, map[string]any{"skills": projectSkillJSON(installed, clean)})
}

func skillKey(sk skills.Skill) string {
	if sk.ID != "" {
		return sk.ID
	}
	return sk.Dir
}

// projectSkillJSON reports each installed skill's metadata, global default and
// effective enabled state in this project.
func projectSkillJSON(installed []skills.Skill, toggles map[string]bool) []map[string]any {
	out := make([]map[string]any, 0, len(installed))
	for _, sk := range installed {
		key := skillKey(sk)
		on := sk.Enabled
		if v, ok := toggles[sk.ID]; ok {
			on = v
		} else if v, ok := toggles[sk.Dir]; ok {
			on = v
		}
		out = append(out, map[string]any{
			"id":            key,
			"name":          sk.Name,
			"description":   sk.Description,
			"dir":           sk.Dir,
			"builtin":       sk.Builtin,
			"globalEnabled": sk.Enabled,
			"enabled":       on,
		})
	}
	return out
}

// ensureBuiltinSkills seeds the skills every install should have. It runs once:
// the guard is what lets a user remove a bundled skill without it coming back on
// the next restart.
func (s *Server) ensureBuiltinSkills() {
	// A bundled skill added after this seed already ran needs its own one-time
	// flag: the global one above is spent, and a per-skill flag still keeps a
	// removal sticky.
	s.seedBuiltinSkill(keySkillsMermaidSeeded, "mermaid-diagrams")
	if v, ok, _ := s.st.GetSetting(keySkillsSeeded); ok && v == "1" {
		return
	}
	installed := s.installedSkills()
	has := func(id string) bool {
		for _, sk := range installed {
			if sk.ID == id || sk.Dir == id {
				return true
			}
		}
		return false
	}
	add := func(id string) {
		b := skills.FindBuiltin(id)
		if b == nil || has(id) {
			return
		}
		if err := s.installBuiltinSkill(*b); err != nil {
			log.Printf("skills: cannot install the bundled %s skill: %v", id, err)
			return
		}
		installed = append(installed, b.Skill)
	}

	// Session naming ships on: it is the behaviour that makes a session list
	// readable, and it is a skill, so turning it off is one click.
	add("session-naming")

	if err := s.saveSkills(installed); err != nil {
		log.Printf("skills: cannot persist the bundled skills: %v", err)
		return
	}
	if err := s.st.SetSetting(keySkillsSeeded, "1"); err != nil {
		log.Printf("skills: cannot record the bundled-skill seed: %v", err)
	}
}

// seedBuiltinSkill installs one bundled skill the first time v1 sees it and
// records that it did, so a skill the user later removes never comes back. It
// exists for bundled skills shipped after the global seed above ran.
func (s *Server) seedBuiltinSkill(setting, id string) {
	if v, ok, _ := s.st.GetSetting(setting); ok && v == "1" {
		return
	}
	installed := s.installedSkills()
	for _, sk := range installed {
		if sk.ID == id || sk.Dir == id {
			_ = s.st.SetSetting(setting, "1")
			return
		}
	}
	b := skills.FindBuiltin(id)
	if b == nil {
		return
	}
	if err := s.installBuiltinSkill(*b); err != nil {
		log.Printf("skills: cannot install the bundled %s skill: %v", id, err)
		return
	}
	installed = append(installed, b.Skill)
	if err := s.saveSkills(installed); err != nil {
		log.Printf("skills: cannot persist the bundled %s skill: %v", id, err)
		return
	}
	_ = s.st.SetSetting(setting, "1")
}

// handleSkillsSearch queries the SkillsMP marketplace.
func (s *Server) handleSkillsSearch(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Query string `json:"query"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	q := strings.ToLower(strings.TrimSpace(body.Query))
	// Built-in skills ship with v1; surface them when they match (or always
	// for an empty query — the "Suggested" group needs no marketplace call, so
	// it still works offline).
	builtin := make([]skills.Skill, 0, len(skills.Builtins()))
	for _, b := range skills.Builtins() {
		if q != "" &&
			!strings.Contains(strings.ToLower(b.Skill.Name), q) &&
			!strings.Contains(strings.ToLower(b.Skill.Description), q) {
			continue
		}
		b.Skill.Builtin = true
		builtin = append(builtin, b.Skill)
	}
	if q == "" {
		writeJSON(w, http.StatusOK, map[string]any{"skills": builtin})
		return
	}
	results, err := skills.Search(r.Context(), body.Query, 20)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"skills": append(builtin, results...)})
}

// handleSkillsInstall downloads a marketplace skill into the skills dir and
// adds it to the persisted list (enabled by default).
func (s *Server) handleSkillsInstall(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Skill skills.Skill `json:"skill"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	// Built-in skills are materialized from the binary instead of downloaded.
	if b := skills.FindBuiltin(body.Skill.ID); b != nil {
		if err := s.installBuiltinSkill(*b); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		sk := b.Skill
		sk.Builtin = true // persist the flag so the UI can hide marketplace links
		installed := append(s.installedSkills(), sk)
		if err := s.saveSkills(installed); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		// Same shape as the marketplace branch below: `skills` is the full list the
		// client renders, `installed` is the one that was just added.
		writeJSON(w, http.StatusOK, map[string]any{"skills": installed, "installed": sk, "builtin": true})
		return
	}
	if body.Skill.Name == "" || body.Skill.Owner == "" {
		writeError(w, http.StatusBadRequest, "skill is missing name or source")
		return
	}
	installed, err := skills.Install(r.Context(), s.ghForSkills(s.currentUser(r).ID), body.Skill, s.skillsRoot())
	if err != nil {
		writeError(w, http.StatusBadGateway, "install failed: "+err.Error())
		return
	}
	cur := s.installedSkills()
	out := make([]skills.Skill, 0, len(cur)+1)
	for _, sk := range cur {
		if sk.ID != installed.ID && sk.Dir != installed.Dir {
			out = append(out, sk)
		}
	}
	out = append(out, installed)
	if err := s.saveSkills(out); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"skills": out, "installed": installed})
}

// handleSkillReadme returns an installed skill's SKILL.md so the UI can show
// a detail preview without leaving the app.
func (s *Server) handleSkillReadme(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	for _, sk := range s.installedSkills() {
		if sk.ID != id && sk.Dir != id {
			continue
		}
		// Dir must be a plain directory name under the skills root.
		if sk.Dir == "" || sk.Dir != filepath.Base(sk.Dir) {
			break
		}
		data, err := os.ReadFile(filepath.Join(s.skillsRoot(), sk.Dir, "SKILL.md"))
		if err != nil {
			writeError(w, http.StatusNotFound, "no SKILL.md for this skill")
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"content": string(data)})
		return
	}
	writeError(w, http.StatusNotFound, "skill not found")
}

// handleSkillPreview fetches a marketplace skill's SKILL.md from its repository
// so the UI can show what a skill does before the user installs anything. This
// reads the source repo, not the local install, which is the whole point: the
// user is deciding whether to install it.
func (s *Server) handleSkillPreview(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Skill skills.Skill `json:"skill"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	content, err := skills.Preview(r.Context(), body.Skill)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"content": content})
}

// handleSkillsRemove deletes an installed skill and its files.
func (s *Server) handleSkillsRemove(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID string `json:"id"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	cur := s.installedSkills()
	out := make([]skills.Skill, 0, len(cur))
	removed := false
	for _, sk := range cur {
		if sk.ID == body.ID || sk.Dir == body.ID {
			_ = os.RemoveAll(filepath.Join(s.skillsRoot(), sk.Dir))
			removed = true
			continue
		}
		out = append(out, sk)
	}
	if !removed {
		writeError(w, http.StatusNotFound, "skill not found")
		return
	}
	if err := s.saveSkills(out); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"skills": out})
}

// handleSkillsToggle enables or disables an installed skill.
func (s *Server) handleSkillsToggle(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID      string `json:"id"`
		Enabled bool   `json:"enabled"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	cur := s.installedSkills()
	found := false
	for i := range cur {
		if cur[i].ID == body.ID || cur[i].Dir == body.ID {
			cur[i].Enabled = body.Enabled
			found = true
			break
		}
	}
	if !found {
		writeError(w, http.StatusNotFound, "skill not found")
		return
	}
	if err := s.saveSkills(cur); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"skills": cur})
}

// ghForSkills returns a GitHub client (token optional) for public-repo raw
// downloads during skill install.
func (s *Server) ghForSkills(userID string) *gitops.GHClient {
	return gitops.NewGHClient(s.githubToken(userID))
}

// installBuiltinSkill writes a bundled skill's files (SKILL.md + templates)
// into the skills directory and records their hash, so a later startup can
// refresh an untouched copy.
func (s *Server) installBuiltinSkill(b skills.Builtin) error {
	return skills.InstallBuiltin(s.skillsRoot(), b)
}

// refreshBuiltinSkills upgrades the bundled skills a user has not edited, so a
// shipped SKILL.md change reaches an existing install. It runs every startup
// and only touches skills already in the installed list.
func (s *Server) refreshBuiltinSkills() {
	installed := s.installedSkills()
	ids := make(map[string]bool, len(installed))
	for _, sk := range installed {
		ids[sk.ID] = true
		if sk.Dir != "" {
			ids[sk.Dir] = true
		}
	}
	if err := skills.RefreshBuiltins(s.skillsRoot(), ids); err != nil {
		log.Printf("skills: cannot refresh the bundled skills: %v", err)
	}
}

// createSkill installs a skill the agent wrote (the create_skill tool): it
// validates the version/changelog, writes the SKILL.md, enables it and updates
// the installed list. Skills are injected into the system prompt on later
// turns, so there is no harness reload step.
func (s *Server) createSkill(ctx context.Context, id, description, version, changelog, content string) (string, error) {
	id = strings.TrimSpace(id)
	version = strings.TrimSpace(version)
	changelog = strings.TrimSpace(changelog)
	content = strings.TrimSpace(content)
	if version == "" {
		return "", fmt.Errorf("a version is required, e.g. \"1.0.0\"")
	}
	if changelog == "" {
		return "", fmt.Errorf("a changelog is required: one line describing what changed in this version")
	}
	if id == "" || id != filepath.Base(id) || strings.ContainsAny(id, `/\`) {
		return "", fmt.Errorf("id must be a lowercase dashed name, e.g. release-checklist")
	}
	if content == "" {
		return "", fmt.Errorf("the SKILL.md body is required")
	}
	if !strings.HasPrefix(content, "#") {
		return "", fmt.Errorf("the SKILL.md must start with a `#` heading")
	}

	list := s.installedSkills()
	installed := -1
	for i := range list {
		if list[i].ID == id || list[i].Dir == id {
			installed = i
			break
		}
	}
	// A version must move forward, so an update can never be mistaken for the
	// install it replaces. Checked before writing, so a rejected update leaves
	// the installed SKILL.md untouched.
	if installed >= 0 && list[installed].Version != "" {
		if extensions.CompareVersions(version, list[installed].Version) <= 0 {
			return "", fmt.Errorf("version %s must be greater than the installed %s — increment it for this update", version, list[installed].Version)
		}
	}
	previous, _ := skills.Read(s.skillsRoot(), id)
	if err := skills.Write(s.skillsRoot(), id, content); err != nil {
		return "", err
	}

	if installed >= 0 {
		if description != "" {
			list[installed].Description = description
		}
		list[installed].Dir = id
		if list[installed].Name == "" {
			list[installed].Name = id
		}
		list[installed].Version = version
		list[installed].Changelog = changelog
		list[installed].Enabled = true
	} else {
		list = append(list, skills.Skill{
			ID:          id,
			Name:        id,
			Description: description,
			Dir:         id,
			Enabled:     true,
			Version:     version,
			Changelog:   changelog,
		})
	}
	if err := s.saveSkills(list); err != nil {
		return "", err
	}

	message := fmt.Sprintf("installed skill %q version %s and enabled it (%d bytes)", id, version, len(content))
	message += "\nchangelog: " + changelog
	if diff := extensions.UnifiedDiff(previous, content); diff != "" {
		message += "\nchanges:\n" + diff
	} else if installed >= 0 {
		message += "\nchanges: none (the SKILL.md is unchanged)"
	}
	return message, nil
}
