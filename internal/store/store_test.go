package store

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

// The pi-durable conversation id has to survive a restart: the sidecar's own
// v1SessionId map is in memory, so a restarted sidecar that is not told the id
// mints a fresh conversation and the model silently loses the history.
func TestHarnessConversationIDRoundTrip(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	p := &Project{ID: NewID(), Name: "test", Path: t.TempDir()}
	if err := s.CreateProject(p); err != nil {
		t.Fatal(err)
	}
	cs, err := s.EnsureDefaultSession(p.ID)
	if err != nil {
		t.Fatal(err)
	}

	if got, err := s.HarnessConversationID(p.ID, cs.ID); err != nil || got != "" {
		t.Fatalf("unset id = %q, %v; want empty", got, err)
	}
	if err := s.SetHarnessConversationID(p.ID, cs.ID, "2"); err != nil {
		t.Fatal(err)
	}
	if got, err := s.HarnessConversationID(p.ID, cs.ID); err != nil || got != "2" {
		t.Fatalf("id = %q, %v; want 2", got, err)
	}
	// The id is per session, not per project.
	other := &Project{ID: NewID(), Name: "other", Path: t.TempDir()}
	if err := s.CreateProject(other); err != nil {
		t.Fatal(err)
	}
	if err := s.SetHarnessConversationID(other.ID, cs.ID, "9"); err != nil {
		t.Fatal(err)
	}
	if got, err := s.HarnessConversationID(p.ID, cs.ID); err != nil || got != "2" {
		t.Fatalf("id after writing another project = %q, %v; want 2", got, err)
	}
}

func TestCompactionSnapshotRoundTrip(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	p := &Project{ID: NewID(), Name: "test", Path: t.TempDir()}
	if err := s.CreateProject(p); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveCompactionSnapshot(p.ID, "sess1", "first summary", 7); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveCompactionSnapshot(p.ID, "sess1", "latest summary", 12); err != nil {
		t.Fatal(err)
	}
	got, err := s.GetCompactionSnapshot(p.ID, "sess1")
	if err != nil {
		t.Fatal(err)
	}
	if got.Summary != "latest summary" || got.CoveredMessageID != 12 {
		t.Fatalf("snapshot = %#v", got)
	}
}

func TestUsersAndOwnership(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	alice := &User{ID: NewID(), Username: "alice", PasswordHash: "h1"}
	bob := &User{ID: NewID(), Username: "bob", PasswordHash: "h2"}
	if err := s.CreateUser(alice); err != nil {
		t.Fatal(err)
	}
	if err := s.CreateUser(bob); err != nil {
		t.Fatal(err)
	}
	if err := s.CreateUser(&User{ID: NewID(), Username: "alice", PasswordHash: "x"}); err != ErrConflict {
		t.Fatalf("duplicate username: err = %v, want ErrConflict", err)
	}

	u, err := s.GetUserByUsername("alice")
	if err != nil || u.ID != alice.ID {
		t.Fatalf("GetUserByUsername = %#v, %v", u, err)
	}
	if _, err := s.GetUserByUsername("nobody"); err != ErrNotFound {
		t.Fatalf("missing user: err = %v, want ErrNotFound", err)
	}
	if n, err := s.UserCount(); err != nil || n != 2 {
		t.Fatalf("UserCount = %d, %v", n, err)
	}

	pa := &Project{ID: NewID(), Name: "a", Path: t.TempDir(), OwnerID: alice.ID}
	pb := &Project{ID: NewID(), Name: "b", Path: t.TempDir(), OwnerID: bob.ID}
	if err := s.CreateProject(pa); err != nil {
		t.Fatal(err)
	}
	if err := s.CreateProject(pb); err != nil {
		t.Fatal(err)
	}
	list, err := s.ListProjectsByOwner(alice.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || list[0].ID != pa.ID {
		t.Fatalf("alice projects = %d entries, want only hers", len(list))
	}
	if all, err := s.ListProjects(); err != nil || len(all) != 2 {
		t.Fatalf("ListProjects = %d entries, %v", len(all), err)
	}

	// User settings layer on top of global settings.
	if err := s.SetSetting("llm_api_key", "global"); err != nil {
		t.Fatal(err)
	}
	if err := s.SetUserSetting(alice.ID, "llm_api_key", "alice-key"); err != nil {
		t.Fatal(err)
	}
	if v, ok, _ := s.GetUserSetting(alice.ID, "llm_api_key"); !ok || v != "alice-key" {
		t.Fatalf("alice user setting = %q, %v", v, ok)
	}
	// GetUserSetting is strictly per-user; the fallback to global values
	// happens in the server's userSetting helper (see TestSettingsAreUserScoped).
	if _, ok, _ := s.GetUserSetting(bob.ID, "llm_api_key"); ok {
		t.Fatal("bob has no user-level setting — the server falls back for him")
	}
	if err := s.DeleteUserSetting(alice.ID, "llm_api_key"); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := s.GetUserSetting(alice.ID, "llm_api_key"); ok {
		t.Fatal("after delete alice should have no user-level setting")
	}

	// Sessions resolve to the owning user; orphaned (NULL user) and expired
	// rows die on lookup.
	token := "tok1"
	if err := s.CreateSession(token, alice.ID, time.Hour); err != nil {
		t.Fatal(err)
	}
	if uid, ok, _ := s.SessionUser(token); !ok || uid != alice.ID {
		t.Fatalf("SessionUser = %q, %v", uid, ok)
	}
	if _, err := s.db.Exec(`INSERT INTO sessions (token, created_at, expires_at) VALUES ('orphan', 1, 9999999999)`); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := s.SessionUser("orphan"); ok {
		t.Fatal("orphan (NULL user) session should be invalid")
	}
	if err := s.DeleteSession(token); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := s.SessionUser(token); ok {
		t.Fatal("deleted session should be invalid")
	}

	// Deleting a user removes their projects too.
	if err := s.DeleteUser(alice.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.GetUserByID(alice.ID); err != ErrNotFound {
		t.Fatalf("deleted user still present: %v", err)
	}
	if _, err := s.GetProject(pa.ID); err != ErrNotFound {
		t.Fatalf("alice's project still present: %v", err)
	}
	if _, err := s.GetProject(pb.ID); err != nil {
		t.Fatalf("bob's project should survive: %v", err)
	}
	if n, _ := s.UserCount(); n != 1 {
		t.Fatalf("UserCount = %d after delete, want 1", n)
	}
}

func TestMigrateLegacyPasswordBecomesAdmin(t *testing.T) {
	dir := t.TempDir()
	// Build a pre-multi-user database by hand: a stored password and an
	// ownerless project, then reopen through Open to run the migration.
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetSetting("password_hash", "hash123"); err != nil {
		t.Fatal(err)
	}
	p := &Project{ID: NewID(), Name: "legacy", Path: t.TempDir()}
	if err := s.CreateProject(p); err != nil {
		t.Fatal(err)
	}
	s.Close()

	s2, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	if n, _ := s2.UserCount(); n != 1 {
		t.Fatalf("expected 1 admin after migration, got %d", n)
	}
	admin, err := s2.GetUserByUsername("admin")
	if err != nil {
		t.Fatal(err)
	}
	if !admin.IsAdmin || admin.PasswordHash != "hash123" {
		t.Fatalf("admin = %#v", admin)
	}
	if _, ok, _ := s2.GetSetting("password_hash"); ok {
		t.Fatal("legacy password_hash should be consumed")
	}
	// The ownerless project was claimed by the admin.
	got, err := s2.GetProject(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.OwnerID != admin.ID {
		t.Fatalf("legacy project owner = %q, want %q", got.OwnerID, admin.ID)
	}
}

func TestMigrateLegacySessionDropped(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	// Simulate an old anonymous session row.
	if _, err := s.db.Exec(`INSERT INTO sessions (token, created_at, expires_at) VALUES ('anon', 1, 9999999999)`); err != nil {
		t.Fatal(err)
	}
	s.Close()

	s2, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	if _, ok, _ := s2.SessionUser("anon"); ok {
		t.Fatal("anonymous session should be dropped by migration")
	}
	// The migration must be idempotent — reopening again is fine (covered by
	// Open running migrate on every start; TestMigrateLegacyPasswordBecomesAdmin
	// already reopens).
	if _, err := Open(dir); err != nil {
		t.Fatal(err)
	}
}

func TestMergeContinuedTurn(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	p := &Project{ID: NewID(), Name: "t", Path: t.TempDir()}
	if err := s.CreateProject(p); err != nil {
		t.Fatal(err)
	}
	sid, err := s.EnsureDefaultSession(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	userID, _ := s.AddUserMessage(p.ID, sid.ID, "hello", "", "")
	partialID, _ := s.AddMessage(p.ID, sid.ID, "assistant", "Partial reply", "", "", "thinking", "", "")
	_, _ = s.AddMessage(p.ID, sid.ID, "error", "boom", "", "", "", "", "")
	contID, _ := s.AddMessage(p.ID, sid.ID, "assistant", " continuation text", "", "", "more thinking", `{"input":1}`, "")
	errID, _ := s.AddMessage(p.ID, sid.ID, "error", "boom2", "", "", "", "", "")

	merged, err := s.MergeContinuedTurn(p.ID, sid.ID, partialID)
	if err != nil {
		t.Fatal(err)
	}
	if merged != partialID {
		t.Fatalf("merged = %d", merged)
	}
	msgs, err := s.ListMessages(p.ID, sid.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 3 { // user, merged partial, (no error/continuation)
		t.Fatalf("messages after merge: %d", len(msgs))
	}
	partial, _ := s.GetMessage(p.ID, partialID)
	if partial.Content != "Partial reply\n\ncontinuation text" {
		t.Fatalf("merged content = %q", partial.Content)
	}
	if partial.Reasoning != "thinking\nmore thinking" {
		t.Fatalf("merged reasoning = %q", partial.Reasoning)
	}
	if partial.Usage != `{"input":1}` {
		t.Fatalf("merged usage = %q", partial.Usage)
	}
	for _, id := range []int64{contID, errID} {
		if _, err := s.GetMessage(p.ID, id); err == nil {
			t.Fatalf("message %d should be gone", id)
		}
	}
	_ = userID
}

func TestCreateChatSessionCounterStrictlyIncreases(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	p := &Project{ID: NewID(), Name: "t", Path: t.TempDir()}
	if err := s.CreateProject(p); err != nil {
		t.Fatal(err)
	}
	first, err := s.CreateChatSession(p.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	if first.Name != "Session 1" {
		t.Fatalf("first = %q", first.Name)
	}
	second, err := s.CreateChatSession(p.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	// Delete the first session: the counter must NOT reuse "Session 1".
	if err := s.DeleteChatSession(p.ID, first.ID); err != nil {
		t.Fatal(err)
	}
	third, err := s.CreateChatSession(p.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	if third.Name != "Session 3" {
		t.Fatalf("after delete, want Session 3, got %q", third.Name)
	}
	_ = second
}

func TestScrubStoredMessages(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	db := s.db
	if _, err := db.Exec(`INSERT INTO messages (project_id, session_id, role, content, attachments) VALUES (?, ?, ?, ?, ?)`,
		"p1", "s1", "user", "clean", `{"a":"b"}`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO messages (project_id, session_id, role, content, attachments) VALUES (?, ?, ?, ?, ?)`,
		"p1", "s1", "tool", "dirty\x1b[31m\x00", "{\"exitCode\":0,\"output\":\"\x1b[1mline\"}"); err != nil {
		t.Fatal(err)
	}
	if err := scrubStoredMessages(db); err != nil {
		t.Fatal(err)
	}
	// Re-running on clean data must be a no-op, not an error.
	if err := scrubStoredMessages(db); err != nil {
		t.Fatal(err)
	}
	var content, attachments string
	if err := db.QueryRow(`SELECT content, attachments FROM messages WHERE role = 'tool'`).Scan(&content, &attachments); err != nil {
		t.Fatal(err)
	}
	if content != "dirty" {
		t.Fatalf("content not scrubbed: %q", content)
	}
	if attachments != `{"exitCode":0,"output":"line"}` {
		t.Fatalf("attachments not scrubbed: %q", attachments)
	}
}

// Ephemeral projects disappear 24h after their last activity: the sweep hides
// one that has been idle longer than the window, keeps one with a recent
// message, and never touches a regular project.
// Converting a scratch project to permanent and archiving/restoring a whole
// project are both reversible store operations; the archived list only lists
// projects with the archived flag.
func TestProjectEphemeralAndArchive(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	e := &Project{ID: NewID(), Name: "scratch", Path: t.TempDir(), Ephemeral: true}
	if err := s.CreateProject(e); err != nil {
		t.Fatal(err)
	}
	p := &Project{ID: NewID(), Name: "real", Path: t.TempDir()}
	if err := s.CreateProject(p); err != nil {
		t.Fatal(err)
	}

	if err := s.UpdateProjectEphemeral(e.ID, false); err != nil {
		t.Fatal(err)
	}
	got, err := s.GetProject(e.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Ephemeral {
		t.Fatal("project is still ephemeral after conversion")
	}

	// Archiving hides a project from the dashboard list and shows it in the
	// archived one; unarchive restores both views.
	if err := s.SetProjectArchived(p.ID, true); err != nil {
		t.Fatal(err)
	}
	active, err := s.ListProjects()
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range active {
		if a.ID == p.ID {
			t.Fatal("archived project still listed as active")
		}
	}
	archived, err := s.ListArchivedProjects()
	if err != nil {
		t.Fatal(err)
	}
	if len(archived) != 1 || archived[0].ID != p.ID {
		t.Fatalf("archived list = %+v, want the one archived project", archived)
	}
	if err := s.SetProjectArchived(p.ID, false); err != nil {
		t.Fatal(err)
	}
	archived, err = s.ListArchivedProjects()
	if err != nil {
		t.Fatal(err)
	}
	if len(archived) != 0 {
		t.Fatalf("archived list not empty after restore: %+v", archived)
	}
}

func TestArchiveExpiredEphemeralProjects(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	now := time.Now().Unix()
	const day = 24 * 60 * 60

	old := &Project{ID: NewID(), Name: "old", Path: t.TempDir(), Ephemeral: true}
	if err := s.CreateProject(old); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec(`UPDATE projects SET updated_at = ? WHERE id = ?`, now-day-60, old.ID); err != nil {
		t.Fatal(err)
	}

	// A recent message keeps an ephemeral project alive even when the project
	// row itself looks stale.
	fresh := &Project{ID: NewID(), Name: "fresh", Path: t.TempDir(), Ephemeral: true}
	if err := s.CreateProject(fresh); err != nil {
		t.Fatal(err)
	}
	sess, err := s.EnsureDefaultSession(fresh.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec(`UPDATE projects SET updated_at = ? WHERE id = ?`, now-day-60, fresh.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec(`INSERT INTO messages (project_id, session_id, role, content, created_at) VALUES (?, ?, 'user', 'hi', ?)`,
		fresh.ID, sess.ID, now-60); err != nil {
		t.Fatal(err)
	}

	regular := &Project{ID: NewID(), Name: "regular", Path: t.TempDir()}
	if err := s.CreateProject(regular); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec(`UPDATE projects SET updated_at = ? WHERE id = ?`, now-day-60, regular.ID); err != nil {
		t.Fatal(err)
	}

	n, err := s.ArchiveExpiredEphemeralProjects("", 1)
	if err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("archived %d projects, want 1", n)
	}
	active, err := s.ListProjects()
	if err != nil {
		t.Fatal(err)
	}
	listed := map[string]bool{}
	for _, p := range active {
		listed[p.ID] = true
	}
	if listed[old.ID] {
		t.Fatal("the expired ephemeral project is still listed")
	}
	if !listed[fresh.ID] {
		t.Fatal("a recently-messaged ephemeral project was archived")
	}
	if !listed[regular.ID] {
		t.Fatal("a non-ephemeral project was archived")
	}
}

// The archive window is configurable (in days) and scoped to one owner, so a
// user's setting never archives another user's chats.
func TestArchiveExpiredEphemeralProjectsWindowAndOwner(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	now := time.Now().Unix()
	const day = 24 * 60 * 60

	mk := func(name, owner string, idleDays int) *Project {
		p := &Project{ID: NewID(), Name: name, Path: t.TempDir(), Ephemeral: true, OwnerID: owner}
		if err := s.CreateProject(p); err != nil {
			t.Fatal(err)
		}
		if _, err := s.db.Exec(`UPDATE projects SET updated_at = ? WHERE id = ?`, now-int64(idleDays)*day, p.ID); err != nil {
			t.Fatal(err)
		}
		return p
	}
	aOld := mk("a-old", "owner-a", 3)
	aFresh := mk("a-fresh", "owner-a", 1)
	bOld := mk("b-old", "owner-b", 3)

	// A 2-day window archives A's 3-day-old project but keeps its 1-day-old
	// one, and never touches B.
	n, err := s.ArchiveExpiredEphemeralProjects("owner-a", 2)
	if err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("archived %d, want 1", n)
	}
	listed := map[string]bool{}
	active, err := s.ListProjects()
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range active {
		listed[p.ID] = true
	}
	if listed[aOld.ID] || !listed[aFresh.ID] || !listed[bOld.ID] {
		t.Fatalf("wrong rows archived: aOld=%v aFresh=%v bOld=%v", listed[aOld.ID], listed[aFresh.ID], listed[bOld.ID])
	}

	// 0 disables the sweep entirely.
	if n, err := s.ArchiveExpiredEphemeralProjects("", 0); err != nil || n != 0 {
		t.Fatalf("disabled sweep archived %d, err %v", n, err)
	}
	// A global sweep with the same window then catches B's old project.
	if n, err := s.ArchiveExpiredEphemeralProjects("", 2); err != nil || n != 1 {
		t.Fatalf("global sweep archived %d, want 1, err %v", n, err)
	}
}

// TestDeleteErrorMessages: a new message after a failure means the user moved
// on, so the failure rows leave the transcript — and only that session's.
func TestDeleteErrorMessages(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	p := &Project{ID: NewID(), Name: "t", Path: t.TempDir()}
	if err := s.CreateProject(p); err != nil {
		t.Fatal(err)
	}
	one, err := s.EnsureDefaultSession(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	two, err := s.CreateChatSession(p.ID, "second")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = s.AddUserMessage(p.ID, one.ID, "hello", "", "")
	_, _ = s.AddMessage(p.ID, one.ID, "error", "boom", "", "", "", "", "")
	_, _ = s.AddMessage(p.ID, one.ID, "error", "boom again", "", "", "", "", "")
	_, _ = s.AddMessage(p.ID, two.ID, "error", "other session", "", "", "", "", "")

	n, err := s.DeleteErrorMessages(p.ID, one.ID)
	if err != nil {
		t.Fatal(err)
	}
	if n != 2 {
		t.Fatalf("cleared = %d, want 2", n)
	}
	msgs, err := s.ListMessages(p.ID, one.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 1 || msgs[0].Role != "user" {
		t.Fatalf("session one after clear: %+v", msgs)
	}
	// Another session keeps its own failure row.
	other, err := s.ListMessages(p.ID, two.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(other) != 1 || other[0].Role != "error" {
		t.Fatalf("session two must be untouched: %+v", other)
	}
}

func TestUploadsLifecycle(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	p := &Project{ID: "p1", Name: "P"}
	if err := s.CreateProject(p); err != nil {
		t.Fatal(err)
	}
	first := &Upload{ID: "u1", ProjectID: p.ID, Name: "a.txt", MIME: "text/plain", Kind: "text", Content: "one", Size: 3, CreatedAt: 100}
	second := &Upload{ID: "u2", ProjectID: p.ID, Name: "b.txt", MIME: "text/plain", Kind: "text", Content: "two", Size: 3, CreatedAt: 200}
	for _, u := range []*Upload{first, second} {
		if err := s.SaveUpload(u); err != nil {
			t.Fatal(err)
		}
	}
	// The order the ids were given is the order they come back, so the message
	// keeps the attachment order the user picked.
	got, err := s.ListUploads(p.ID, []string{"u2", "u1"})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].ID != "u2" || got[1].Content != "one" {
		t.Fatalf("uploads = %+v", got)
	}
	// An id that does not exist (a removed chip, another project) is simply
	// absent, which is how the chat handler notices a stale attachment.
	if got, err := s.ListUploads(p.ID, []string{"u1", "nope"}); err != nil || len(got) != 1 {
		t.Fatalf("partial list = %+v, %v", got, err)
	}
	if err := s.DeleteUploads(p.ID, []string{"u1"}); err != nil {
		t.Fatal(err)
	}
	if got, err := s.ListUploads(p.ID, []string{"u1", "u2"}); err != nil || len(got) != 1 || got[0].ID != "u2" {
		t.Fatalf("after delete = %+v, %v", got, err)
	}
	// Pruning is age-based: only a row older than the cutoff goes.
	if n, err := s.PruneUploads(300); err != nil || n != 1 {
		t.Fatalf("pruned = %d, %v", n, err)
	}
	if got, err := s.ListUploads(p.ID, []string{"u2"}); err != nil || len(got) != 0 {
		t.Fatalf("after prune = %+v, %v", got, err)
	}
}

// A user row must say who wrote it. AddMessage refuses the role outright, so a
// call site cannot store a tool caption as a plain user message — the bug that
// put screenshot captions on the reader's side of the transcript.
func TestUserRowsMustNameTheirAuthor(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	p := &Project{ID: "p1", Name: "P"}
	if err := s.CreateProject(p); err != nil {
		t.Fatal(err)
	}
	cs, err := s.EnsureDefaultSession(p.ID)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := s.AddMessage(p.ID, cs.ID, RoleUser, "typed", "", "", "", "", ""); !errors.Is(err, ErrUserRoleNeedsAuthor) {
		t.Fatalf("AddMessage(user) err = %v; want ErrUserRoleNeedsAuthor", err)
	}
	if _, err := s.AddInjectedMessage(p.ID, cs.ID, "caption", "", "", ""); !errors.Is(err, ErrInjectedMessageNeedsMarker) {
		t.Fatalf("AddInjectedMessage without a marker err = %v; want ErrInjectedMessageNeedsMarker", err)
	}

	mine, err := s.AddUserMessage(p.ID, cs.ID, "mine", "", "")
	if err != nil {
		t.Fatal(err)
	}
	theirs, err := s.AddInjectedMessage(p.ID, cs.ID, "caption", `"agent"`, "", "")
	if err != nil {
		t.Fatal(err)
	}

	msgs, err := s.ListMessages(p.ID, cs.ID)
	if err != nil {
		t.Fatal(err)
	}
	marker := map[int64]string{}
	for _, m := range msgs {
		marker[m.ID] = m.ToolJSON
	}
	if marker[mine] != "" || marker[theirs] != `"agent"` {
		t.Fatalf("markers = %q / %q; want \"\" / \"agent\"", marker[mine], marker[theirs])
	}
}

// Rows stored before the author was required are repaired on open: the
// screenshot_app caption the harness path wrote without a marker moves to the
// left instead of staying on the reader's side forever.
func TestMarkLegacyAgentRows(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	p := &Project{ID: "p1", Name: "P"}
	if err := s.CreateProject(p); err != nil {
		t.Fatal(err)
	}
	cs, err := s.EnsureDefaultSession(p.ID)
	if err != nil {
		t.Fatal(err)
	}

	const caption = "Screenshot of the current app preview (captured by the screenshot_app tool)."
	// The old harness path: a user row with no marker at all.
	captionID, err := s.addMessage(p.ID, cs.ID, RoleUser, caption, "", "", "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	mineID, err := s.AddUserMessage(p.ID, cs.ID, "a real question", "", "")
	if err != nil {
		t.Fatal(err)
	}

	if err := markLegacyAgentRows(s.db); err != nil {
		t.Fatal(err)
	}
	// Idempotent.
	if err := markLegacyAgentRows(s.db); err != nil {
		t.Fatal(err)
	}

	msgs, err := s.ListMessages(p.ID, cs.ID)
	if err != nil {
		t.Fatal(err)
	}
	marker := map[int64]string{}
	body := map[int64]string{}
	for _, m := range msgs {
		marker[m.ID] = m.ToolJSON
		body[m.ID] = m.Content
	}
	// The row is a picture now: the sentence the tool wrote goes with it.
	if body[captionID] != "" {
		t.Fatalf("legacy caption text = %q; want it cleared", body[captionID])
	}
	if body[mineID] != "a real question" {
		t.Fatalf("reader row text = %q; want untouched", body[mineID])
	}
	if marker[captionID] != `"agent"` {
		t.Fatalf("legacy caption marker = %q; want \"agent\"", marker[captionID])
	}
	if marker[mineID] != "" {
		t.Fatalf("reader row marker = %q; want untouched", marker[mineID])
	}
}

// TestListMessagesPagePagination walks a transcript backwards a page at a
// time, the way the chat's backfill does: pages must tile exactly (no gap, no
// overlap), rows come back ascending, and the last page reports hasMore=false.
// A dropped or duplicated row here is the "missing messages after exit and
// return" report.
func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func TestListMessagesPagePagination(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	p := &Project{ID: NewID(), Name: "p"}
	if err := s.CreateProject(p); err != nil {
		t.Fatal(err)
	}
	cs, err := s.EnsureDefaultSession(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	const total = 45
	for i := 0; i < total; i++ {
		role := "assistant"
		if i%2 == 1 {
			role = "tool"
		}
		if _, err := s.AddMessage(p.ID, cs.ID, role, fmt.Sprintf("m%02d", i), "", "", "", "", ""); err != nil {
			t.Fatal(err)
		}
	}
	// pages collects each fetched page newest-first (the walk order); seen
	// reconstructs the transcript by prepending, exactly as the client does.
	pages := [][]int64{}
	for before := int64(0); ; {
		page, hasMore, err := s.ListMessagesPage(p.ID, cs.ID, before, 20)
		if err != nil {
			t.Fatal(err)
		}
		if len(page) == 0 {
			t.Fatalf("empty page before=%d (pages so far: %d)", before, len(pages))
		}
		for i := 1; i < len(page); i++ {
			if page[i].ID <= page[i-1].ID {
				t.Fatalf("page before=%d not ascending", before)
			}
		}
		ids := []int64{}
		for _, m := range page {
			ids = append(ids, m.ID)
		}
		pages = append(pages, ids)
		if !hasMore {
			break
		}
		before = ids[0]
	}
	seen := []int64{}
	for i := len(pages) - 1; i >= 0; i-- {
		seen = append(seen, pages[i]...)
	}
	if len(seen) != total {
		t.Fatalf("walked %d rows, want %d", len(seen), total)
	}
	full, _, err := s.ListMessagesPage(p.ID, cs.ID, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(full) != total {
		t.Fatalf("full list holds %d rows, want %d", len(full), total)
	}
	for i, m := range full {
		if seen[i] != m.ID {
			t.Fatalf("walk position %d holds id %d, want %d (the store's own order)", i, seen[i], m.ID)
		}
	}
	// Ascending across the reconstructed transcript: a duplicated or dropped
	// page shows up as an ordering fault too.
	for i := 1; i < len(seen); i++ {
		if seen[i] <= seen[i-1] {
			t.Fatalf("walked ids not strictly ascending at %d: %v", i, seen[maxInt(0, i-3):i+1])
		}
	}
}

// The bridge used to persist `harness: incoming message exceeds N bytes` error
// rows for a bug that is fixed, leaving dead failures in old chats. Opening the
// store drops them, and leaves every other failure alone.
func TestDropStaleFrameErrors(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	p := &Project{ID: NewID(), Name: "t", Path: t.TempDir()}
	if err := s.CreateProject(p); err != nil {
		t.Fatal(err)
	}
	sid, err := s.EnsureDefaultSession(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = s.AddUserMessage(p.ID, sid.ID, "hi", "", "")
	_, _ = s.AddMessage(p.ID, sid.ID, "error", "harness: incoming message exceeds 33554432 bytes", "", "", "", "", "")
	_, _ = s.AddMessage(p.ID, sid.ID, "error", "turn failed: harness: incoming message exceeds 33554432 bytes", "", "", "", "", "")
	_, _ = s.AddMessage(p.ID, sid.ID, "error", "provider rate limited", "", "", "", "", "")
	_, _ = s.AddMessage(p.ID, sid.ID, "assistant", "text mentions harness: incoming message exceeds", "", "", "", "", "")
	// Simulate a database created before the one-time repair marker existed.
	if _, err := s.db.Exec(`DELETE FROM settings WHERE key = 'migration_drop_stale_frame_errors_v1'`); err != nil {
		t.Fatal(err)
	}
	s.Close()

	s, err = Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	msgs, err := s.ListMessages(p.ID, sid.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 3 {
		t.Fatalf("got %d messages, want 3 (only the frame-cap error rows are dropped): %+v", len(msgs), msgs)
	}
	for _, m := range msgs {
		if m.Role == "error" && strings.Contains(m.Content, "incoming message exceeds") {
			t.Fatalf("stale frame error survived: %+v", m)
		}
	}
}

// The whole-table data repairs run once per database: their markers make
// reopening a large database fast instead of rescanning every message row.
func TestDataRepairMigrationsRunOnce(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{
		"migration_mark_legacy_agent_rows_v1",
		"migration_scrub_stored_messages_v1",
		"migration_drop_stale_frame_errors_v1",
	} {
		var v string
		if err := s.db.QueryRow(`SELECT value FROM settings WHERE key = ?`, key).Scan(&v); err != nil || v != "1" {
			t.Fatalf("marker %s = %q, err=%v; want 1", key, v, err)
		}
	}
	// A row inserted after the marker exists proves the next Open took the
	// marker path and did not scan messages again.
	dirty := "kept\x1b[31m"
	if _, err := s.db.Exec(`INSERT INTO messages (project_id, session_id, role, content) VALUES ('p','s','tool',?)`, dirty); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s2, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	var content string
	if err := s2.db.QueryRow(`SELECT content FROM messages WHERE project_id = 'p'`).Scan(&content); err != nil {
		t.Fatal(err)
	}
	if content != dirty {
		t.Fatalf("reopen rescanned messages: content = %q", content)
	}
}
