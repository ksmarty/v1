// Package skills discovers agent skills on the SkillsMP marketplace
// (skillsmp.com) and installs them into the local data directory. A skill is a
// directory containing a SKILL.md (plus optional scripts/templates); installed
// skills are injected into the agent's system prompt.
package skills

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"v1/internal/gitops"
)

const apiBase = "https://skillsmp.com"

// Skill is one skill on the marketplace (or installed locally).
type Skill struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Author      string `json:"author"`
	Description string `json:"description"`
	GitHubURL   string `json:"githubUrl"`
	SkillsMPURL string `json:"skillsmpUrl"`
	Stars       int64  `json:"stars"`
	Branch      string `json:"branch"`
	SourcePath  string `json:"sourcePath"`
	Owner       string `json:"owner"`
	Repo        string `json:"repo"`
	Dir         string `json:"dir"`
	Enabled     bool   `json:"enabled"`
	Builtin     bool   `json:"builtin,omitempty"`
	Version     string `json:"version,omitempty"`
	Changelog   string `json:"changelog,omitempty"`
}

// Write writes a skill's SKILL.md into root/<id>. It refuses an id that is not a
// plain directory name, so a skill cannot be written outside root.
func Write(root, id, content string) error {
	if id == "" || id != filepath.Base(id) || strings.ContainsAny(id, `/\`) {
		return os.ErrInvalid
	}
	dest := filepath.Join(root, id)
	if err := os.MkdirAll(dest, 0o755); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dest, "SKILL.md"), []byte(content), 0o644)
}

// Read returns an installed skill's SKILL.md, or an empty string when it is not
// installed.
func Read(root, id string) (string, error) {
	if id == "" || id != filepath.Base(id) || strings.ContainsAny(id, `/\`) {
		return "", os.ErrInvalid
	}
	data, err := os.ReadFile(filepath.Join(root, id, "SKILL.md"))
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil
		}
		return "", err
	}
	return string(data), nil
}

// Search queries the SkillsMP index.
//
// The marketplace moved to `GET /api/v1/skills/search?q=…&limit=…` and retired
// the original `/api/skills?search=…`, which Cloudflare now rejects (403 "Attention
// Required") — every search surfaced as a 502 from the handler. The response is
// also wrapped: `{"success":true,"data":{"skills":[…]}}`, with the repository
// location folded into `githubUrl` (`…/tree/<branch>/<path>`) rather than the
// separate `route` object the old payload carried. Anonymous access is allowed
// with lower rate limits; `V1_SKILLSMP_API_KEY` raises them when set.
func Search(ctx context.Context, q string, limit int) ([]Skill, error) {
	return search(ctx, apiBase, q, limit)
}

func search(ctx context.Context, base, q string, limit int) ([]Skill, error) {
	if limit <= 0 || limit > 50 {
		limit = 20
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet,
		base+"/api/v1/skills/search?q="+escape(q)+"&limit="+strconv.Itoa(limit), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "v1")
	req.Header.Set("Accept", "application/json")
	if key := os.Getenv("V1_SKILLSMP_API_KEY"); key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("skillsmp API error (HTTP %d)", resp.StatusCode)
	}
	var out struct {
		Success bool   `json:"success"`
		Error   string `json:"error"`
		Message string `json:"message"`
		Data    struct {
			Skills []struct {
				ID              string `json:"id"`
				Name            string `json:"name"`
				Author          string `json:"author"`
				Description     string `json:"description"`
				GitHubURL       string `json:"githubUrl"`
				SkillURL        string `json:"skillUrl"`
				Stars           int64  `json:"stars"`
				ContentLanguage string `json:"contentLanguage"`
				UpdatedAt       int64  `json:"updatedAt"`
			} `json:"skills"`
		} `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&out); err != nil {
		return nil, err
	}
	if !out.Success {
		msg := out.Message
		if msg == "" {
			msg = out.Error
		}
		if msg == "" {
			msg = "request rejected"
		}
		return nil, fmt.Errorf("skillsmp API error: %s", msg)
	}
	skills := make([]Skill, 0, len(out.Data.Skills))
	for _, s := range out.Data.Skills {
		sk := Skill{
			ID:          s.ID,
			Name:        s.Name,
			Author:      s.Author,
			Description: s.Description,
			GitHubURL:   s.GitHubURL,
			Stars:       s.Stars,
			SkillsMPURL: s.SkillURL,
			Branch:      "main",
			SourcePath:  ".",
		}
		// The repository location comes from the GitHub URL alone now, so a
		// skill installs from the directory the entry actually names.
		sk.Owner, sk.Repo, sk.Branch, sk.SourcePath = parseGitHubSource(s.GitHubURL)
		if sk.Branch == "" {
			sk.Branch = "main"
		}
		if sk.SourcePath == "" {
			sk.SourcePath = "."
		}
		if sk.SkillsMPURL == "" && sk.Owner != "" && sk.Repo != "" {
			sk.SkillsMPURL = fmt.Sprintf("%s/creators/%s/%s", apiBase, sk.Owner, sk.Repo)
		}
		skills = append(skills, sk)
	}
	return skills, nil
}

// parseGitHubURL extracts owner/repo and the path tail from a github URL.
func parseGitHubURL(u string) (owner, repo, rest string) {
	u = strings.TrimPrefix(u, "https://github.com/")
	u = strings.TrimPrefix(u, "http://github.com/")
	parts := strings.SplitN(u, "/", 3)
	if len(parts) < 2 {
		return "", "", ""
	}
	if len(parts) == 2 {
		return parts[0], parts[1], ""
	}
	return parts[0], parts[1], strings.TrimPrefix(parts[2], "/")
}

// parseGitHubSource splits a marketplace `githubUrl` into the repository and the
// location inside it. The marketplace points at a tree URL
// (`https://github.com/owner/repo/tree/<branch>/<dir>`), so the branch and the
// directory both have to be recovered from it; a plain repository URL leaves
// them empty, and the caller defaults to the default branch and the root.
func parseGitHubSource(u string) (owner, repo, branch, path string) {
	var rest string
	owner, repo, rest = parseGitHubURL(u)
	rest = strings.Trim(rest, "/")
	if !strings.HasPrefix(rest, "tree/") {
		return owner, repo, "", ""
	}
	rest = strings.TrimPrefix(rest, "tree/")
	branch, path, _ = strings.Cut(rest, "/")
	return owner, repo, strings.Trim(branch, "/"), strings.Trim(path, "/")
}

func escape(s string) string {
	r := strings.NewReplacer(" ", "+", "&", "%26", "=", "%3D", "#", "%23")
	return r.Replace(s)
}

// Install downloads the skill's directory from GitHub into root/<dir> and
// returns the record with Dir and a fresh id (the marketplace id may be too
// long for a directory name).
func Install(ctx context.Context, gh *gitops.GHClient, s Skill, root string) (Skill, error) {
	if s.Owner == "" || s.Repo == "" {
		return Skill{}, fmt.Errorf("skill source is missing owner/repo")
	}
	dir := sanitize(s.Name)
	if dir == "" {
		dir = sanitize(s.Owner + "-" + s.Repo)
	}
	if dir == "" {
		return Skill{}, fmt.Errorf("could not derive a directory name for the skill")
	}
	dest := filepath.Join(root, dir)
	if err := os.RemoveAll(dest); err != nil {
		return Skill{}, err
	}
	if err := os.MkdirAll(dest, 0o755); err != nil {
		return Skill{}, err
	}

	httpc := &http.Client{Timeout: 30 * time.Second}
	treeURL := fmt.Sprintf("https://api.github.com/repos/%s/%s/git/trees/%s?recursive=1",
		s.Owner, s.Repo, s.Branch)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, treeURL, nil)
	if err != nil {
		return Skill{}, err
	}
	req.Header.Set("User-Agent", "v1")
	if gh != nil && gh.Token != "" {
		req.Header.Set("Authorization", "Bearer "+gh.Token)
	}
	resp, err := httpc.Do(req)
	if err != nil {
		return Skill{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return Skill{}, fmt.Errorf("GitHub API error (HTTP %d) listing %s/%s", resp.StatusCode, s.Owner, s.Repo)
	}
	var tree struct {
		Tree []struct {
			Path string `json:"path"`
			Type string `json:"type"`
		} `json:"tree"`
		Truncated bool `json:"truncated"`
	}
	// The recursive tree can be tens of MB for large repos — a small cap made
	// big repositories fail with "unexpected EOF" mid-decode.
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<20)).Decode(&tree); err != nil {
		return Skill{}, fmt.Errorf("reading repository tree: %w", err)
	}
	if tree.Truncated {
		return Skill{}, fmt.Errorf("repository tree is too large to install")
	}

	prefix := strings.Trim(s.SourcePath, "/")
	prefixDir := prefix + "/"
	// Marketplace paths usually point at the SKILL.md file itself; detect that
	// so we download just that one file instead of treating it as a directory.
	isFile := false
	if prefix != "" && prefix != "." {
		for _, t := range tree.Tree {
			if t.Type == "blob" && t.Path == prefix {
				isFile = true
				break
			}
		}
	}
	count := 0
	for _, t := range tree.Tree {
		if t.Type != "blob" {
			continue
		}
		var rel string
		if isFile {
			if t.Path == prefix {
				rel = "SKILL.md"
			} else {
				continue
			}
		} else {
			switch {
			case prefix == "" || prefix == ".":
				rel = t.Path
			case t.Path == prefix:
				continue // the SKILL.md path itself may equal the prefix dir
			case strings.HasPrefix(t.Path, prefixDir):
				rel = strings.TrimPrefix(t.Path, prefixDir)
			default:
				continue
			}
		}
		if rel == "" {
			continue
		}
		rawURL := fmt.Sprintf("https://raw.githubusercontent.com/%s/%s/%s/%s",
			s.Owner, s.Repo, s.Branch, t.Path)
		if err := download(ctx, httpc, rawURL, filepath.Join(dest, rel)); err != nil {
			return Skill{}, err
		}
		count++
	}
	if count == 0 {
		_ = os.RemoveAll(dest)
		return Skill{}, fmt.Errorf("no files found under %s in %s/%s", prefix, s.Owner, s.Repo)
	}
	s.ID = dir
	s.Dir = dir
	s.Enabled = true
	return s, nil
}

// previewPaths lists the repository paths a SKILL.md could live at, given the
// path a marketplace entry points at, in the order worth trying. An entry names
// either the skill's directory or its SKILL.md directly.
func previewPaths(sourcePath string) []string {
	prefix := strings.Trim(strings.TrimPrefix(strings.TrimSpace(sourcePath), "./"), "/")
	if prefix == "." {
		prefix = ""
	}
	lower := strings.ToLower(prefix)
	if lower == "skill.md" {
		prefix = ""
	} else if strings.HasSuffix(lower, "/skill.md") {
		prefix = strings.TrimSuffix(prefix[:len(prefix)-len("/skill.md")], "/")
	}
	paths := make([]string, 0, 2)
	if prefix != "" {
		paths = append(paths, prefix+"/SKILL.md")
	}
	// The repository root is the last resort: a marketplace path can point at a
	// subdirectory while the SKILL.md itself sits at the top.
	return append(paths, "SKILL.md")
}

// Preview fetches a skill's SKILL.md from its repository so the UI can show what
// a skill does before the user installs it. Installed skills are read from disk
// instead; this one has to go to the source.
func Preview(ctx context.Context, s Skill) (string, error) {
	if s.Owner == "" || s.Repo == "" {
		return "", fmt.Errorf("skill source is missing owner/repo")
	}
	branch := s.Branch
	if branch == "" {
		branch = "main"
	}
	paths := previewPaths(s.SourcePath)

	client := &http.Client{Timeout: 20 * time.Second}
	for _, p := range paths {
		url := fmt.Sprintf("https://raw.githubusercontent.com/%s/%s/%s/%s", s.Owner, s.Repo, branch, p)
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return "", err
		}
		req.Header.Set("User-Agent", "v1")
		resp, err := client.Do(req)
		if err != nil {
			return "", err
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		resp.Body.Close()
		if readErr != nil {
			return "", readErr
		}
		switch {
		case resp.StatusCode == http.StatusOK:
			return string(body), nil
		case resp.StatusCode == http.StatusNotFound:
			continue // a wrong guess; the next candidate may be right
		default:
			// Rate limiting or a network fault will not be fixed by another path.
			return "", fmt.Errorf("GitHub returned HTTP %d", resp.StatusCode)
		}
	}
	return "", fmt.Errorf("no SKILL.md found in %s/%s", s.Owner, s.Repo)
}

func download(ctx context.Context, c *http.Client, url, dest string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "v1")
	resp, err := c.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GitHub raw error (HTTP %d) for %s", resp.StatusCode, url)
	}
	if resp.ContentLength > 4<<20 {
		return fmt.Errorf("file %s is too large (over 4 MB)", url)
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	f, err := os.Create(dest)
	if err != nil {
		return err
	}
	defer f.Close()
	n, err := io.Copy(f, io.LimitReader(resp.Body, 4<<20+1))
	if err != nil {
		return err
	}
	if n > 4<<20 {
		return fmt.Errorf("file %s is too large (over 4 MB)", url)
	}
	return nil
}

// Enabled resolves which installed skills are available in a project. An
// explicit project toggle wins over the skill's global Enabled default.
func Enabled(installed []Skill, toggles map[string]bool) []Skill {
	out := make([]Skill, 0, len(installed))
	for _, s := range installed {
		if s.Dir == "" {
			continue
		}
		on := s.Enabled
		if v, ok := toggles[s.ID]; ok {
			on = v
		} else if v, ok := toggles[s.Dir]; ok {
			on = v
		}
		if on {
			out = append(out, s)
		}
	}
	return out
}

// CatalogPrompt lists the project's enabled skills compactly. The agent loads
// a skill's full instructions on demand with the use_skill tool, instead of
// every enabled SKILL.md being pasted into the system prompt on every turn.
func CatalogPrompt(installed []Skill, toggles map[string]bool) string {
	list := Enabled(installed, toggles)
	if len(list) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("You have skills available through the `use_skill` tool. Before starting a task that matches one of the skills below, call `use_skill` with its id to load its full instructions, then follow them. Do not assume a skill's contents until you have loaded it.\n")
	for _, s := range list {
		id := s.ID
		if id == "" {
			id = s.Dir
		}
		b.WriteString("\n- `")
		b.WriteString(id)
		b.WriteString("` (")
		b.WriteString(s.Name)
		b.WriteString(")")
		if desc := strings.Join(strings.Fields(s.Description), " "); desc != "" {
			b.WriteString(": ")
			b.WriteString(desc)
		}
	}
	b.WriteString("\n")
	return b.String()
}

// Load returns a skill's full SKILL.md plus any supporting files (templates,
// scripts, references), bounded so one pathological skill cannot flood the
// context.
func Load(root, id string) (string, error) {
	if id == "" || id != filepath.Base(id) || strings.ContainsAny(id, `/\`) {
		return "", os.ErrInvalid
	}
	dir := filepath.Join(root, id)
	data, err := os.ReadFile(filepath.Join(dir, "SKILL.md"))
	if err != nil {
		return "", err
	}
	var b strings.Builder
	b.WriteString(strings.TrimSpace(string(data)))

	var files []string
	err = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if rel == "SKILL.md" || strings.HasSuffix(rel, ".bak") || strings.HasPrefix(filepath.Base(rel), ".") {
			return nil
		}
		files = append(files, rel)
		return nil
	})
	if err != nil {
		return "", err
	}
	sort.Strings(files)

	const maxSupportBytes = 128 << 10
	total := b.Len()
	omitted := false
	for _, rel := range files {
		content, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(rel)))
		if err != nil {
			continue
		}
		if total+len(content) > maxSupportBytes {
			omitted = true
			break
		}
		b.WriteString("\n\n--- Supporting file: ")
		b.WriteString(rel)
		b.WriteString(" ---\n")
		b.WriteString(strings.TrimSpace(string(content)))
		total += len(content)
	}
	if omitted {
		b.WriteString("\n\n(Additional supporting files were omitted because the skill is too large to load in one call.)")
	}
	return b.String(), nil
}

// sanitize turns a name into a safe directory name.
func sanitize(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_', r == '.':
			b.WriteRune(r)
		default:
			b.WriteRune('-')
		}
	}
	out := strings.Trim(strings.TrimPrefix(b.String(), "."), "-")
	if out == "" {
		return "skill"
	}
	return out
}
