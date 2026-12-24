// Package store wraps the SQLite database holding all v1 state.
package store

import (
	"crypto/rand"
	"database/sql"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"time"

	"v1/internal/credentials"
	"v1/internal/sanitize"

	_ "modernc.org/sqlite"
)

// ErrNotFound is returned when a row does not exist.
var ErrNotFound = errors.New("not found")

// ErrConflict is returned when a unique constraint rejects a row (duplicate
// username, etc.).
var ErrConflict = errors.New("conflict")

// Store provides typed access to the v1 database.
type Store struct {
	db *sql.DB
}

// Open creates (if needed) and opens the database at $DATA_DIR/v1.db.
func Open(dataDir string) (*Store, error) {
	if err := os.MkdirAll(filepath.Join(dataDir, "projects"), 0o755); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", filepath.Join(dataDir, "v1.db"))
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	for _, p := range []string{
		"PRAGMA journal_mode=WAL",
		"PRAGMA busy_timeout=5000",
	} {
		if _, err := db.Exec(p); err != nil {
			db.Close()
			return nil, fmt.Errorf("%s: %w", p, err)
		}
	}
	if err := migrate(db); err != nil {
		db.Close()
		return nil, err
	}
	return &Store{db: db}, nil
}

func migrate(db *sql.DB) error {
	_, err := db.Exec(`
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS user_settings (
  user_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  created_at INTEGER,
  expires_at INTEGER
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  repo_url TEXT,
  preview_command TEXT,
  instructions TEXT,
  created_at INTEGER,
  updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  session_id TEXT,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  tool_json TEXT,
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_messages_project_id ON messages(project_id, id);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id);
CREATE TABLE IF NOT EXISTS chat_sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_project ON chat_sessions(project_id);
CREATE TABLE IF NOT EXISTS compaction_snapshots (
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL,
  covered_message_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, session_id)
);
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  content TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  category TEXT NOT NULL DEFAULT 'fact',
  importance REAL NOT NULL DEFAULT 1,
  last_accessed INTEGER NOT NULL DEFAULT 0,
  access_count INTEGER NOT NULL DEFAULT 0,
  tags TEXT NOT NULL DEFAULT '',
  embedding BLOB,
  embedding_model TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_memories_project ON memories(project_id, id);
CREATE TABLE IF NOT EXISTS plans (
  project_id TEXT PRIMARY KEY,
  plan_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pending_asks (
  id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  question TEXT NOT NULL,
  options TEXT NOT NULL DEFAULT '[]',
  questions TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, session_id)
);
CREATE TABLE IF NOT EXISTS queued_messages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  attachments TEXT NOT NULL DEFAULT '[]',
  steer INTEGER NOT NULL DEFAULT 0,
  held INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0,
  queued_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_queued_messages_session ON queued_messages (project_id, session_id, position);
CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  mime TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'text',
  content TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_uploads_project ON uploads (project_id, created_at);
CREATE TABLE IF NOT EXISTS vercel_deploys (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  state TEXT NOT NULL,
  error TEXT,
  deployment_id TEXT,
  url TEXT,
  target TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id);
`)
	if err != nil {
		return err
	}
	// Columns added after their tables first shipped, for existing databases.
	if err := migrateAddColumns(db, "messages", map[string]string{
		"model":       "ALTER TABLE messages ADD COLUMN model TEXT",
		"reasoning":   "ALTER TABLE messages ADD COLUMN reasoning TEXT",
		"usage":       "ALTER TABLE messages ADD COLUMN usage TEXT",
		"attachments": "ALTER TABLE messages ADD COLUMN attachments TEXT",
		"session_id":  "ALTER TABLE messages ADD COLUMN session_id TEXT",
		"checkpoint":  "ALTER TABLE messages ADD COLUMN checkpoint TEXT",
	}); err != nil {
		return err
	}
	// Chat sessions split each project's history into independent threads.
	// Pre-session rows belong to the project's default session, created on
	// first access; compaction snapshots and pending asks become per-session.
	if err := rebuildTableForSessions(db, "compaction_snapshots", `
CREATE TABLE compaction_snapshots_v2 (
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL,
  covered_message_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, session_id)
)`,
		`SELECT project_id, '', summary, covered_message_id, created_at FROM compaction_snapshots`); err != nil {
		return err
	}
	if err := rebuildTableForSessions(db, "pending_asks", `
CREATE TABLE pending_asks_v2 (
  id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  question TEXT NOT NULL,
  options TEXT NOT NULL DEFAULT '[]',
  questions TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, session_id)
)`,
		`SELECT id, project_id, '', question, options, NULL, created_at FROM pending_asks`); err != nil {
		return err
	}
	if err := migrateAddColumns(db, "projects", map[string]string{
		"instructions": "ALTER TABLE projects ADD COLUMN instructions TEXT",
		"auto_push":    "ALTER TABLE projects ADD COLUMN auto_push INTEGER DEFAULT 0",
	}); err != nil {
		return err
	}
	if err := migrateAddColumns(db, "sessions", map[string]string{
		"user_id": "ALTER TABLE sessions ADD COLUMN user_id TEXT",
	}); err != nil {
		return err
	}
	if err := migrateAddColumns(db, "projects", map[string]string{
		"owner_id": "ALTER TABLE projects ADD COLUMN owner_id TEXT",
	}); err != nil {
		return err
	}
	if err := migrateAddColumns(db, "pending_asks", map[string]string{
		"questions": "ALTER TABLE pending_asks ADD COLUMN questions TEXT",
	}); err != nil {
		return err
	}
	if err := migrateLegacyUsers(db); err != nil {
		return err
	}
	if err := migrateAddColumns(db, "memories", map[string]string{
		"enabled": "ALTER TABLE memories ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1",
	}); err != nil {
		return err
	}
	if err := migrateAddColumns(db, "memories", map[string]string{
		"category":      "ALTER TABLE memories ADD COLUMN category TEXT NOT NULL DEFAULT 'fact'",
		"importance":    "ALTER TABLE memories ADD COLUMN importance REAL NOT NULL DEFAULT 1",
		"last_accessed": "ALTER TABLE memories ADD COLUMN last_accessed INTEGER NOT NULL DEFAULT 0",
		"access_count":  "ALTER TABLE memories ADD COLUMN access_count INTEGER NOT NULL DEFAULT 0",
	}); err != nil {
		return err
	}
	// tags and embedding back the semantic retrieval added after memories
	// shipped: tags are a separate short signal for the ranker, and embedding
	// holds the packed float32 vector (empty for rows written before an
	// embedding provider was configured).
	if err := migrateAddColumns(db, "memories", map[string]string{
		"tags":            "ALTER TABLE memories ADD COLUMN tags TEXT NOT NULL DEFAULT ''",
		"embedding":       "ALTER TABLE memories ADD COLUMN embedding BLOB",
		"embedding_model": "ALTER TABLE memories ADD COLUMN embedding_model TEXT NOT NULL DEFAULT ''",
	}); err != nil {
		return err
	}
	if err := migrateAddColumns(db, "users", map[string]string{
		"oidc": "ALTER TABLE users ADD COLUMN oidc INTEGER NOT NULL DEFAULT 0",
	}); err != nil {
		return err
	}
	if err := migrateAddColumns(db, "chat_sessions", map[string]string{
		"archived": "ALTER TABLE chat_sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0",
		// The pi-durable conversation backing this chat session. It has to be
		// durable: the sidecar's own v1SessionId map is in memory, so a
		// restarted sidecar would otherwise mint a fresh conversation for an
		// existing session and the model would silently lose the history.
		"harness_conversation_id": "ALTER TABLE chat_sessions ADD COLUMN harness_conversation_id TEXT",
	}); err != nil {
		return err
	}
	if err := migrateAddColumns(db, "projects", map[string]string{
		"session_seq": "ALTER TABLE projects ADD COLUMN session_seq INTEGER NOT NULL DEFAULT 0",
		// The named system prompt this project runs, chosen from the user's
		// library. NULL inherits whatever the account has active.
		"prompt_id": "ALTER TABLE projects ADD COLUMN prompt_id TEXT",
	}); err != nil {
		return err
	}
	// Seed the auto-naming counter so existing projects don't start below their
	// current session count (new names never collide with existing "Session N").
	if _, err := db.Exec(`UPDATE projects SET session_seq = (SELECT COUNT(*) FROM chat_sessions WHERE chat_sessions.project_id = projects.id) WHERE session_seq = 0`); err != nil {
		return err
	}
	if err := runOnceMigration(db, "mark_legacy_agent_rows_v1", func() error {
		return markLegacyAgentRows(db)
	}); err != nil {
		return err
	}
	if err := runOnceMigration(db, "scrub_stored_messages_v1", func() error {
		return scrubStoredMessages(db)
	}); err != nil {
		return err
	}
	if err := runOnceMigration(db, "drop_stale_frame_errors_v1", func() error {
		return dropStaleFrameErrors(db)
	}); err != nil {
		return err
	}
	if err := migrateAddColumns(db, "projects", map[string]string{
		"preview_disabled": "ALTER TABLE projects ADD COLUMN preview_disabled INTEGER NOT NULL DEFAULT 0",
		// DEFAULT 1 grandfathers projects created before the toggle existed: the
		// Vercel button kept working for them. New projects are inserted with an
		// explicit 0 (see CreateProject), so Vercel is opt-in from now on.
		"vercel_enabled": "ALTER TABLE projects ADD COLUMN vercel_enabled INTEGER NOT NULL DEFAULT 1",
		"vercel_project": "ALTER TABLE projects ADD COLUMN vercel_project TEXT NOT NULL DEFAULT ''",
		// NULL means "decide from the repo URL": the GitHub tab is a property of
		// the project being a GitHub repo, not something to ask about up front.
		"github_tab": "ALTER TABLE projects ADD COLUMN github_tab TEXT",
		// Ephemeral chats are scratch projects: the dashboard groups them and
		// the sweeper archives them 24h after their last activity.
		"ephemeral": "ALTER TABLE projects ADD COLUMN ephemeral INTEGER NOT NULL DEFAULT 0",
		"archived":  "ALTER TABLE projects ADD COLUMN archived INTEGER NOT NULL DEFAULT 0",
		// NULL means "decide from the workspace": the Vercel button appears when
		// the project has a vercel.json, the same auto contract the GitHub tab
		// has with the repo URL.
		"vercel_mode": "ALTER TABLE projects ADD COLUMN vercel_mode TEXT",
		// JSON map of credential id -> enabled, overriding the global
		// auto-enable default for this project.
		"credential_toggles": "ALTER TABLE projects ADD COLUMN credential_toggles TEXT",
		// JSON array of project-scoped credentials (secrets local to this
		// project), separate from the user's global credential library.
		"project_credentials": "ALTER TABLE projects ADD COLUMN project_credentials TEXT",
		// JSON map of skill id -> enabled, overriding each skill's global
		// enabled default for this project.
		"skill_toggles": "ALTER TABLE projects ADD COLUMN skill_toggles TEXT",
		// JSON map of MCP server id -> enabled, overriding each server's
		// global enabled default for this project.
		"mcp_toggles": "ALTER TABLE projects ADD COLUMN mcp_toggles TEXT",
	}); err != nil {
		return err
	}
	// Grandfather explicit opt-ins from the old boolean: a project the user
	// switched on keeps its button under the new Auto/Always/Never selector.
	if _, err := db.Exec(`UPDATE projects SET vercel_mode = 'on' WHERE vercel_enabled = 1 AND vercel_mode IS NULL`); err != nil {
		return err
	}
	return nil
}

// runOnceMigration runs a data-repair migration once per database and records
// a marker in settings. The repairs scan the whole messages table (which can
// be hundreds of MB), so re-running them on every startup turned a restart
// into a multi-minute outage: reading every message and running the sanitizer
// regexes over already-clean rows. A failed run leaves no marker, and each
// repair is idempotent, so it is retried on the next startup.
func runOnceMigration(db *sql.DB, name string, fn func() error) error {
	key := "migration_" + name
	var done string
	err := db.QueryRow(`SELECT value FROM settings WHERE key = ?`, key).Scan(&done)
	if err == nil && done == "1" {
		return nil
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if err := fn(); err != nil {
		return err
	}
	_, err = db.Exec(`INSERT INTO settings (key, value) VALUES (?, '1')
		ON CONFLICT(key) DO UPDATE SET value = '1'`, key)
	return err
}

// markLegacyAgentRows repairs user rows that a tool wrote before the store
// required an author. The harness path stored the screenshot_app caption as a
// plain user message, so those rows rendered on the reader's side as if they
// had written them. That caption is the only text the app ever injected without
// a marker; the literal is frozen here on purpose, because a migration must
// describe the data it was written against, not follow a constant that may
// change later. Idempotent: an already-marked row is left alone.
//
// The caption itself is dropped as well. It said what the tool call above it
// already says, and it was never the reader's to read back: the screenshot is
// the message, so those rows keep their image and lose the sentence.
func markLegacyAgentRows(db *sql.DB) error {
	_, err := db.Exec(`UPDATE messages
		SET tool_json = '"agent"', content = ''
		WHERE role = 'user'
		  AND content = 'Screenshot of the current app preview (captured by the screenshot_app tool).'`)
	return err
}

// scrubStoredMessages sanitizes message text that was stored before the
// sanitizer existed (raw command output with ANSI escapes, control bytes or
// invalid UTF-8). It runs once at startup and is idempotent: already-clean
// text passes through unchanged, so re-runs are cheap. This is what makes
// chats broken before the sanitizer recoverable — without it, a retry would
// rebuild the request from the same poisoned rows. (Live requests are also
// scrubbed at the LLM API boundary, but cleaning the source keeps UI dumps
// and future rebuilds clean too.)
func scrubStoredMessages(db *sql.DB) error {
	rows, err := db.Query(`SELECT id, content, attachments FROM messages`)
	if err != nil {
		return err
	}
	type fix struct {
		id          int64
		content     string
		attachments string
	}
	var fixes []fix
	for rows.Next() {
		var id int64
		var content string
		var attachments sql.NullString
		if err := rows.Scan(&id, &content, &attachments); err != nil {
			rows.Close()
			return err
		}
		c2, cChanged := sanitize.Scrub(content)
		a2, aChanged := sanitize.Scrub(attachments.String)
		if cChanged || aChanged {
			fixes = append(fixes, fix{id: id, content: c2, attachments: a2})
		}
	}
	rows.Close()
	for _, f := range fixes {
		if _, err := db.Exec(`UPDATE messages SET content = ?, attachments = ? WHERE id = ?`, f.content, f.attachments, f.id); err != nil {
			return err
		}
	}
	return nil
}

// dropStaleFrameErrors removes the error rows the pi-durable bridge used to
// persist when a JSON-RPC frame outgrew its cap (`harness: incoming message
// exceeds N bytes`). That was a transport failure of a fixed bug — the bridge
// now drains oversize frames and the watch snapshot no longer ships the whole
// transcript — so the rows are dead noise sitting in every chat that ever
// reattached to a long session. The match is a substring on purpose: some
// callers wrapped the bridge error, and both forms are the same dead failure.
// Idempotent.
func dropStaleFrameErrors(db *sql.DB) error {
	_, err := db.Exec(`DELETE FROM messages WHERE role = 'error' AND content LIKE '%incoming message exceeds %'`)
	return err
}

// rebuildTableForSessions moves a pre-session table to the per-session shape
// when it still lacks a session_id column: create the new table, copy the old
// rows with an empty session, drop the old table, rename. Idempotent.
func rebuildTableForSessions(db *sql.DB, table, createSQL, copySQL string) error {
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('` + table + `') WHERE name = 'session_id'`).Scan(&n); err != nil {
		return err
	}
	if n > 0 {
		return nil
	}
	if _, err := db.Exec(createSQL + `;
INSERT INTO ` + table + `_v2 ` + copySQL + `;
DROP TABLE ` + table + `;
ALTER TABLE ` + table + `_v2 RENAME TO ` + table + `;`); err != nil {
		return err
	}
	return nil
}

// migrateLegacyUsers converts a pre-multi-user database: the single stored
// password becomes the admin user, anonymous sessions are dropped, and
// ownerless projects are claimed by an admin (or the oldest user). Idempotent.
func migrateLegacyUsers(db *sql.DB) error {
	if _, err := db.Exec(`DELETE FROM sessions WHERE user_id IS NULL`); err != nil {
		return err
	}
	var count int
	if err := db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&count); err != nil {
		return err
	}
	ownerID := ""
	if count == 0 {
		var hash string
		err := db.QueryRow(`SELECT value FROM settings WHERE key = 'password_hash'`).Scan(&hash)
		if errors.Is(err, sql.ErrNoRows) {
			return nil // setup screen still required
		}
		if err != nil {
			return err
		}
		ownerID = NewID()
		if _, err := db.Exec(`INSERT INTO users (id, username, password_hash, is_admin, created_at) VALUES (?, 'admin', ?, 1, ?)`,
			ownerID, hash, now()); err != nil {
			return err
		}
		if _, err := db.Exec(`DELETE FROM settings WHERE key = 'password_hash'`); err != nil {
			return err
		}
	} else {
		// Ownerless projects (e.g. created while auth was disabled) go to the
		// first admin, or the oldest user when no admin exists.
		err := db.QueryRow(`SELECT id FROM users WHERE is_admin = 1 ORDER BY created_at LIMIT 1`).Scan(&ownerID)
		if errors.Is(err, sql.ErrNoRows) {
			ownerID = ""
		} else if err != nil {
			return err
		}
		if ownerID == "" {
			err = db.QueryRow(`SELECT id FROM users ORDER BY created_at LIMIT 1`).Scan(&ownerID)
			if errors.Is(err, sql.ErrNoRows) {
				return nil
			}
			if err != nil {
				return err
			}
		}
	}
	_, err := db.Exec(`UPDATE projects SET owner_id = ? WHERE owner_id IS NULL`, ownerID)
	return err
}

// migrateAddColumns ALTERs the given columns onto table when missing.
func migrateAddColumns(db *sql.DB, table string, want map[string]string) error {
	rows, err := db.Query(`PRAGMA table_info(` + table + `)`)
	if err != nil {
		return err
	}
	have := map[string]bool{}
	for rows.Next() {
		var cid, notnull, pk int
		var name, typ string
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk); err != nil {
			rows.Close()
			return err
		}
		have[name] = true
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	for name, ddl := range want {
		if have[name] {
			continue
		}
		if _, err := db.Exec(ddl); err != nil {
			return err
		}
	}
	return nil
}

// Close closes the database.
func (s *Store) Close() error { return s.db.Close() }

// NewID returns a random 12-character hex ID.
func NewID() string {
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

func now() int64 { return time.Now().Unix() }

// ---- settings ----

// GetSetting returns the value for key and whether it exists.
func (s *Store) GetSetting(key string) (string, bool, error) {
	var v string
	err := s.db.QueryRow(`SELECT value FROM settings WHERE key = ?`, key).Scan(&v)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return v, true, nil
}

// SetSetting upserts a settings value.
func (s *Store) SetSetting(key, value string) error {
	_, err := s.db.Exec(`INSERT INTO settings (key, value) VALUES (?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, value)
	return err
}

// DeleteSetting removes a settings key.
func (s *Store) DeleteSetting(key string) error {
	_, err := s.db.Exec(`DELETE FROM settings WHERE key = ?`, key)
	return err
}

// ---- users ----

// User is a row of the users table.
type User struct {
	ID           string
	Username     string
	PasswordHash string
	IsAdmin      bool
	OIDC         bool
	CreatedAt    int64
}

// CreateUser inserts a user; ErrConflict when the username is taken.
func (s *Store) CreateUser(u *User) error {
	if _, err := s.db.Exec(`INSERT INTO users (id, username, password_hash, is_admin, oidc, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
		u.ID, u.Username, u.PasswordHash, boolInt(u.IsAdmin), boolInt(u.OIDC), now()); err != nil {
		if isUniqueErr(err) {
			return ErrConflict
		}
		return err
	}
	return nil
}

// GetUserByUsername returns a user by exact username, or ErrNotFound.
func (s *Store) GetUserByUsername(username string) (*User, error) {
	return scanUser(s.db.QueryRow(`SELECT id, username, password_hash, is_admin, oidc, created_at FROM users WHERE username = ?`, username))
}

// GetUserByID returns a user by id, or ErrNotFound.
func (s *Store) GetUserByID(id string) (*User, error) {
	return scanUser(s.db.QueryRow(`SELECT id, username, password_hash, is_admin, oidc, created_at FROM users WHERE id = ?`, id))
}

// ListUsers returns all users, oldest first.
func (s *Store) ListUsers() ([]*User, error) {
	rows, err := s.db.Query(`SELECT id, username, password_hash, is_admin, oidc, created_at FROM users ORDER BY created_at, username`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*User{}
	for rows.Next() {
		u, err := scanUser(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

// SetUserPassword replaces a user's password hash, or returns ErrNotFound.
func (s *Store) SetUserPassword(id, hash string) error {
	res, err := s.db.Exec(`UPDATE users SET password_hash = ? WHERE id = ?`, hash, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// SetUserAdmin flips a user's admin flag, or returns ErrNotFound.
func (s *Store) SetUserAdmin(id string, isAdmin bool) error {
	res, err := s.db.Exec(`UPDATE users SET is_admin = ? WHERE id = ?`, boolInt(isAdmin), id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// SetUserOIDC marks whether a user authenticates via OIDC, or ErrNotFound.
func (s *Store) SetUserOIDC(id string, oidc bool) error {
	res, err := s.db.Exec(`UPDATE users SET oidc = ? WHERE id = ?`, boolInt(oidc), id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// AdminCount returns the number of admin users.
func (s *Store) AdminCount() (int, error) {
	var n int
	err := s.db.QueryRow(`SELECT COUNT(*) FROM users WHERE is_admin = 1`).Scan(&n)
	return n, err
}

// DeleteUser removes a user, their user settings and their projects (rows
// only — the caller removes the project directories).
func (s *Store) DeleteUser(id string) error {
	projects, err := s.ListProjectsByOwner(id)
	if err != nil {
		return err
	}
	for _, p := range projects {
		if err := s.DeleteProject(p.ID); err != nil {
			return err
		}
	}
	if _, err := s.db.Exec(`DELETE FROM user_settings WHERE user_id = ?`, id); err != nil {
		return err
	}
	_, err = s.db.Exec(`DELETE FROM users WHERE id = ?`, id)
	return err
}

// UserCount returns the number of users.
func (s *Store) UserCount() (int, error) {
	var n int
	err := s.db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&n)
	return n, err
}

// ClaimOwnerlessProjects assigns every project without an owner (legacy
// rows, or projects created while auth was disabled) to ownerID.
func (s *Store) ClaimOwnerlessProjects(ownerID string) error {
	_, err := s.db.Exec(`UPDATE projects SET owner_id = ? WHERE owner_id IS NULL OR owner_id = ''`, ownerID)
	return err
}

// ---- user settings ----

// GetUserSetting returns a user's value for key and whether it exists.
// Global settings (shared) act as the fallback layer below these.
func (s *Store) GetUserSetting(userID, key string) (string, bool, error) {
	var v string
	err := s.db.QueryRow(`SELECT value FROM user_settings WHERE user_id = ? AND key = ?`, userID, key).Scan(&v)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return v, true, nil
}

// SetUserSetting upserts a user's settings value.
func (s *Store) SetUserSetting(userID, key, value string) error {
	_, err := s.db.Exec(`INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
		ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value`, userID, key, value)
	return err
}

// SeedUserSetting sets value for key on every user that has no value for it
// yet. Used to roll a global default out to existing accounts without
// clobbering their own choices.
func (s *Store) SeedUserSetting(key, value string) (int64, error) {
	res, err := s.db.Exec(`INSERT INTO user_settings (user_id, key, value)
		SELECT id, ?, ? FROM users
		WHERE NOT EXISTS (SELECT 1 FROM user_settings WHERE user_id = users.id AND key = ?)`,
		key, value, key)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// DeleteUserSetting removes a user's settings key.
func (s *Store) DeleteUserSetting(userID, key string) error {
	_, err := s.db.Exec(`DELETE FROM user_settings WHERE user_id = ? AND key = ?`, userID, key)
	return err
}

func scanUser(row scanner) (*User, error) {
	var u User
	var isAdmin, oidc int
	if err := row.Scan(&u.ID, &u.Username, &u.PasswordHash, &isAdmin, &oidc, &u.CreatedAt); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	u.IsAdmin = isAdmin != 0
	u.OIDC = oidc != 0
	return &u, nil
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func isUniqueErr(err error) bool {
	return err != nil && strings.Contains(err.Error(), "UNIQUE")
}

// ---- todos ----

// Todo is one item in a project's task list maintained by the agent.
type Todo struct {
	Title string `json:"title"`
	Done  bool   `json:"done"`
	// Status is the current marker: pending, in_progress or done. Done is kept for
	// the older shape — the tool reported only that — and Normalize reconciles the
	// two so a list written before the field existed still renders correctly.
	Status string `json:"status,omitempty"`
}

// Normalize reconciles the two ways a todo can say where it stands, so every
// reader sees one shape. An explicit in_progress wins over a stale done flag,
// because a list that says an item is being worked on and also finished is the
// in_progress one the model just wrote.
func (t Todo) Normalize() Todo {
	switch {
	case t.Status == "in_progress":
		t.Done = false
	case t.Done || t.Status == "done":
		t.Done = true
		t.Status = "done"
	default:
		t.Status = "pending"
	}
	return t
}

// todoSettingKey returns the settings key backing a project's todo list.
func todoSettingKey(projectID string) string { return "project_todos:" + projectID }

// GetTodos returns a project's todo list (empty when none was ever set).
func (s *Store) GetTodos(projectID string) ([]Todo, error) {
	v, ok, err := s.GetSetting(todoSettingKey(projectID))
	if err != nil || !ok || v == "" {
		return []Todo{}, err
	}
	var out []Todo
	if err := json.Unmarshal([]byte(v), &out); err != nil {
		return []Todo{}, nil
	}
	for i := range out {
		out[i] = out[i].Normalize()
	}
	return out, nil
}

// SetTodos stores a project's todo list.
func (s *Store) SetTodos(projectID string, todos []Todo) error {
	if todos == nil {
		todos = []Todo{}
	}
	data, err := json.Marshal(todos)
	if err != nil {
		return err
	}
	return s.SetSetting(todoSettingKey(projectID), string(data))
}

// ---- pending asks ----

// PendingAsk is a question from the agent's ask_user tool awaiting an answer.
// Persisted so the question survives app reloads and server restarts — the
// live channel (askRegistry) is in-memory, this is the durable record.
type PendingAsk struct {
	ID       string
	Question string
	Options  []string
	// QuestionsJSON holds the full questions array for multi-question asks
	// (empty for a single question, which lives in Question/Options).
	QuestionsJSON string
}

// SetPendingAsk records the project's pending ask_user question, replacing
// any previous one (only one can be pending per project).
func (s *Store) SetPendingAsk(projectID, sessionID, id, question string, options []string, questionsJSON string) error {
	if options == nil {
		options = []string{}
	}
	data, err := json.Marshal(options)
	if err != nil {
		return err
	}
	_, err = s.db.Exec(`INSERT INTO pending_asks (id, project_id, session_id, question, options, questions, created_at) VALUES (?, ?, ?, ?, ?, NULLIF(?, ''), ?)
		ON CONFLICT(project_id, session_id) DO UPDATE SET id = excluded.id, question = excluded.question, options = excluded.options, questions = excluded.questions, created_at = excluded.created_at`,
		id, projectID, sessionID, question, string(data), questionsJSON, time.Now().Unix())
	return err
}

// GetPendingAsk returns the project's pending ask, or ErrNotFound when none.
func (s *Store) GetPendingAsk(projectID, sessionID string) (*PendingAsk, error) {
	var a PendingAsk
	var opts string
	err := s.db.QueryRow(`SELECT id, question, options, COALESCE(questions, '') FROM pending_asks WHERE project_id = ? AND session_id = ?`, projectID, sessionID).
		Scan(&a.ID, &a.Question, &opts, &a.QuestionsJSON)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal([]byte(opts), &a.Options); err != nil {
		a.Options = nil
	}
	return &a, nil
}

// ClearPendingAsk removes the project's pending ask (answered, timed out, or
// superseded by a new turn).
func (s *Store) ClearPendingAsk(projectID, sessionID string) error {
	_, err := s.db.Exec(`DELETE FROM pending_asks WHERE project_id = ? AND session_id = ?`, projectID, sessionID)
	return err
}

// ---- push subscriptions ----

// PushSubscription is a browser push endpoint registered for a user. One row
// per device: the endpoint is the natural key, so re-registering the same
// device refreshes it rather than accumulating duplicates.
type PushSubscription struct {
	Endpoint  string
	UserID    string
	P256dh    string
	Auth      string
	UserAgent string
	CreatedAt int64
	SeenAt    int64
}

// SavePushSubscription records or refreshes a subscription.
func (s *Store) SavePushSubscription(sub PushSubscription) error {
	now := time.Now().Unix()
	_, err := s.db.Exec(`INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, user_agent, created_at, seen_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, user_agent = excluded.user_agent, seen_at = excluded.seen_at`,
		sub.Endpoint, sub.UserID, sub.P256dh, sub.Auth, sub.UserAgent, now, now)
	return err
}

// ListPushSubscriptions returns the user's devices, most recently seen first.
func (s *Store) ListPushSubscriptions(userID string) ([]PushSubscription, error) {
	rows, err := s.db.Query(`SELECT endpoint, user_id, p256dh, auth, user_agent, created_at, seen_at
		FROM push_subscriptions WHERE user_id = ? ORDER BY seen_at DESC`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []PushSubscription
	for rows.Next() {
		var sub PushSubscription
		if err := rows.Scan(&sub.Endpoint, &sub.UserID, &sub.P256dh, &sub.Auth, &sub.UserAgent, &sub.CreatedAt, &sub.SeenAt); err != nil {
			return nil, err
		}
		out = append(out, sub)
	}
	return out, rows.Err()
}

// DeletePushSubscription removes one of the user's devices. The user is part of
// the condition so one account can never delete another's subscription.
func (s *Store) DeletePushSubscription(userID, endpoint string) error {
	_, err := s.db.Exec(`DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?`, userID, endpoint)
	return err
}

// ---- sessions ----

// CreateSession stores a session token for a user with the given TTL.
func (s *Store) CreateSession(token, userID string, ttl time.Duration) error {
	t := time.Now()
	_, err := s.db.Exec(`INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)`,
		token, userID, t.Unix(), t.Add(ttl).Unix())
	return err
}

// SessionUser returns the user id of a valid, unexpired session token, or
// ("", false) when the token is missing, expired or orphaned. Expired and
// orphaned rows are cleaned up on the way.
func (s *Store) SessionUser(token string) (string, bool, error) {
	var userID sql.NullString
	var expires int64
	err := s.db.QueryRow(`SELECT user_id, expires_at FROM sessions WHERE token = ?`, token).Scan(&userID, &expires)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	if !userID.Valid || time.Now().Unix() > expires {
		_, _ = s.db.Exec(`DELETE FROM sessions WHERE token = ?`, token)
		return "", false, nil
	}
	return userID.String, true, nil
}

// DeleteSession removes a session token.
func (s *Store) DeleteSession(token string) error {
	_, err := s.db.Exec(`DELETE FROM sessions WHERE token = ?`, token)
	return err
}

// ---- projects ----

// Project is a row of the projects table.
type Project struct {
	ID             string
	Name           string
	Path           string
	RepoURL        string
	PreviewCommand string
	Instructions   string
	// PromptID names one of the user's system prompts; empty inherits the
	// account default, and no prompts at all means the built-in base.
	PromptID        string
	OwnerID         string
	AutoPush        bool
	PreviewDisabled bool
	// VercelEnabled is opt-in: the zero value is off, so a project only talks to
	// Vercel after the toggle is switched on.
	VercelEnabled bool
	// GitHubTab decides whether the chat offers the GitHub tab: "" (auto) shows
	// it only for a project whose repoUrl is on GitHub, "on" shows it always,
	// "off" never.
	GitHubTab string
	// VercelMode decides whether the chat offers the Vercel button and the
	// agent its deploy tools: "" (auto) shows the button when the workspace
	// has a vercel.json, "on" always, "off" never.
	VercelMode string
	// VercelProject is the Vercel project this one deploys to, once it has been
	// linked to a Git repository. Empty means deployments create a project named
	// after the v1 project instead.
	VercelProject string
	// Ephemeral marks a scratch chat: the dashboard groups these separately and
	// they auto-archive 24h after their last activity. Archived hides a project
	// from the dashboard without deleting its data.
	Ephemeral bool
	Archived  bool
	// CredentialToggles overrides the global auto-enable default per credential
	// id for this project.
	CredentialToggles map[string]bool
	// Credentials are secrets created inside this project, not in the global
	// library. Their values are never included in API metadata responses.
	Credentials []credentials.Credential
	// SkillToggles overrides each installed skill's global enabled state for
	// this project, keyed by skill id. Only overrides differing from the
	// global default are stored.
	SkillToggles map[string]bool
	// McpToggles overrides each MCP server's global enabled state for this
	// project, keyed by server id. Only overrides differing from the global
	// default are stored.
	McpToggles map[string]bool
	CreatedAt  int64
	UpdatedAt  int64
}

// CreateProject inserts a project, stamping created_at/updated_at.
func (s *Store) CreateProject(p *Project) error {
	t := now()
	p.CreatedAt = t
	p.UpdatedAt = t
	toggles, _ := credentials.EncodeToggles(p.CredentialToggles)
	skillToggles, _ := credentials.EncodeToggles(p.SkillToggles)
	mcpToggles, _ := credentials.EncodeToggles(p.McpToggles)
	_, err := s.db.Exec(`INSERT INTO projects (id, name, path, repo_url, preview_command, instructions, owner_id, auto_push, preview_disabled, vercel_enabled, github_tab, vercel_project, ephemeral, prompt_id, credential_toggles, skill_toggles, mcp_toggles, created_at, updated_at)
		VALUES (?, ?, ?, NULLIF(?, ''), NULLIF(?, ''), NULLIF(?, ''), NULLIF(?, ''), ?, ?, ?, NULLIF(?, ''), ?, ?, NULLIF(?, ''), NULLIF(?, ''), NULLIF(?, ''), NULLIF(?, ''), ?, ?)`,
		p.ID, p.Name, p.Path, p.RepoURL, p.PreviewCommand, p.Instructions, p.OwnerID, boolInt(p.AutoPush), boolInt(p.PreviewDisabled), boolInt(p.VercelEnabled), p.GitHubTab, p.VercelProject, boolInt(p.Ephemeral), p.PromptID, toggles, skillToggles, mcpToggles, p.CreatedAt, p.UpdatedAt)
	return err
}

type scanner interface {
	Scan(...any) error
}

func scanProject(row scanner) (*Project, error) {
	var p Project
	var repoURL, previewCmd, instructions, promptID, ownerID, githubTab, vercelProject, vercelMode, credentialToggles, projectCredentials, skillToggles, mcpToggles sql.NullString
	var autoPush, previewDisabled, vercelEnabled, ephemeral, archived int
	if err := row.Scan(&p.ID, &p.Name, &p.Path, &repoURL, &previewCmd, &instructions, &ownerID, &autoPush, &previewDisabled, &vercelEnabled, &githubTab, &vercelProject, &vercelMode, &ephemeral, &archived, &p.CreatedAt, &p.UpdatedAt, &promptID, &credentialToggles, &projectCredentials, &skillToggles, &mcpToggles); err != nil {
		return nil, err
	}
	p.RepoURL = repoURL.String
	p.PreviewCommand = previewCmd.String
	p.Instructions = instructions.String
	p.PromptID = promptID.String
	p.CredentialToggles = credentials.ParseToggles(credentialToggles.String)
	p.Credentials = credentials.Parse(projectCredentials.String)
	p.SkillToggles = credentials.ParseToggles(skillToggles.String)
	p.McpToggles = credentials.ParseToggles(mcpToggles.String)
	p.OwnerID = ownerID.String
	p.AutoPush = autoPush != 0
	p.PreviewDisabled = previewDisabled != 0
	p.VercelEnabled = vercelEnabled != 0
	p.GitHubTab = githubTab.String
	p.VercelProject = vercelProject.String
	p.VercelMode = vercelMode.String
	p.Ephemeral = ephemeral != 0
	p.Archived = archived != 0
	return &p, nil
}

const projectCols = `id, name, path, repo_url, preview_command, instructions, owner_id, auto_push, preview_disabled, vercel_enabled, github_tab, vercel_project, vercel_mode, ephemeral, archived, created_at, updated_at, prompt_id, credential_toggles, project_credentials, skill_toggles, mcp_toggles`

// UpdateProjectAutoPush toggles the per-project auto-push flag.
func (s *Store) UpdateProjectAutoPush(id string, autoPush bool) error {
	_, err := s.db.Exec(`UPDATE projects SET auto_push = ?, updated_at = ? WHERE id = ?`, boolInt(autoPush), now(), id)
	return err
}

// UpdateProjectPreviewDisabled toggles the per-project preview-disabled flag.
func (s *Store) UpdateProjectPreviewDisabled(id string, disabled bool) error {
	_, err := s.db.Exec(`UPDATE projects SET preview_disabled = ?, updated_at = ? WHERE id = ?`, boolInt(disabled), now(), id)
	return err
}

// UpdateProjectVercelEnabled toggles the per-project Vercel integration.
func (s *Store) UpdateProjectVercelEnabled(id string, enabled bool) error {
	_, err := s.db.Exec(`UPDATE projects SET vercel_enabled = ?, updated_at = ? WHERE id = ?`, boolInt(enabled), now(), id)
	return err
}

// SetProjectVercelProject records which Vercel project this one deploys to,
// once its Git repository has been imported there.
func (s *Store) SetProjectVercelProject(id, name string) error {
	_, err := s.db.Exec(`UPDATE projects SET vercel_project = ?, updated_at = ? WHERE id = ?`, name, now(), id)
	return err
}

// UpdateProjectCredentialToggles stores the project's per-credential enable
// overrides.
func (s *Store) UpdateProjectCredentialToggles(id string, toggles map[string]bool) error {
	raw, err := credentials.EncodeToggles(toggles)
	if err != nil {
		return err
	}
	_, err = s.db.Exec(`UPDATE projects SET credential_toggles = NULLIF(?, ''), updated_at = ? WHERE id = ?`, raw, now(), id)
	return err
}

// UpdateProjectCredentials replaces the project's project-scoped credentials.
func (s *Store) UpdateProjectCredentials(id string, list []credentials.Credential) error {
	raw, err := credentials.Encode(list)
	if err != nil {
		return err
	}
	_, err = s.db.Exec(`UPDATE projects SET project_credentials = NULLIF(?, ''), updated_at = ? WHERE id = ?`, raw, now(), id)
	return err
}

// UpdateProjectSkillToggles stores the project's per-skill enable overrides.
func (s *Store) UpdateProjectSkillToggles(id string, toggles map[string]bool) error {
	raw, err := credentials.EncodeToggles(toggles)
	if err != nil {
		return err
	}
	_, err = s.db.Exec(`UPDATE projects SET skill_toggles = NULLIF(?, ''), updated_at = ? WHERE id = ?`, raw, now(), id)
	return err
}

// UpdateProjectMcpToggles stores the project's per-MCP-server enable overrides.
func (s *Store) UpdateProjectMcpToggles(id string, toggles map[string]bool) error {
	raw, err := credentials.EncodeToggles(toggles)
	if err != nil {
		return err
	}
	_, err = s.db.Exec(`UPDATE projects SET mcp_toggles = NULLIF(?, ''), updated_at = ? WHERE id = ?`, raw, now(), id)
	return err
}

// UpdateProjectPrompt records which of the user's system prompts this project
// runs. Empty means "inherit the account default".
func (s *Store) UpdateProjectPrompt(id, promptID string) error {
	_, err := s.db.Exec(`UPDATE projects SET prompt_id = NULLIF(?, ''), updated_at = ? WHERE id = ?`, promptID, now(), id)
	return err
}

// UpdateProjectGitHubTab sets the per-project GitHub tab preference: "" to
// decide automatically from the repo URL, "on" or "off" to override it.
func (s *Store) UpdateProjectGitHubTab(id, mode string) error {
	_, err := s.db.Exec(`UPDATE projects SET github_tab = NULLIF(?, ''), updated_at = ? WHERE id = ?`, mode, now(), id)
	return err
}

// UpdateProjectVercelMode sets the per-project Vercel preference: "" shows
// the button when the workspace has a vercel.json, "on" always, "off" never.
func (s *Store) UpdateProjectVercelMode(id, mode string) error {
	_, err := s.db.Exec(`UPDATE projects SET vercel_mode = NULLIF(?, ''), updated_at = ? WHERE id = ?`, mode, now(), id)
	return err
}

// UpdateProjectSettings rewrites the user-editable project fields.
func (s *Store) UpdateProjectSettings(id, name, previewCommand, instructions string) error {
	_, err := s.db.Exec(`UPDATE projects SET name = ?, preview_command = NULLIF(?, ''), instructions = NULLIF(?, ''), updated_at = ? WHERE id = ?`,
		name, previewCommand, instructions, now(), id)
	return err
}

// RenameProject updates just the project's display name (the agent's
// set_project_name tool).
func (s *Store) RenameProject(id, name string) error {
	_, err := s.db.Exec(`UPDATE projects SET name = ?, updated_at = ? WHERE id = ?`, name, now(), id)
	return err
}

// GetProject returns the project with the given ID or ErrNotFound.
func (s *Store) GetProject(id string) (*Project, error) {
	p, err := scanProject(s.db.QueryRow(`SELECT `+projectCols+` FROM projects WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return p, err
}

// ListProjects returns all active projects sorted by updated_at descending.
func (s *Store) ListProjects() ([]*Project, error) {
	return s.listProjects(`SELECT `+projectCols+` FROM projects WHERE archived = 0 ORDER BY updated_at DESC`, nil)
}

// ListProjectsByOwner returns a user's active projects sorted by updated_at
// descending.
func (s *Store) ListProjectsByOwner(ownerID string) ([]*Project, error) {
	return s.listProjects(`SELECT `+projectCols+` FROM projects WHERE owner_id = ? AND archived = 0 ORDER BY updated_at DESC`, ownerID)
}

// ArchiveExpiredEphemeralProjects hides ephemeral projects whose last activity
// is older than days days. Activity is the later of the last chat message
// (either side, so sending one extends the window) and any project touch. A
// non-positive days disables the sweep. An empty ownerID sweeps every owner;
// otherwise only that owner's projects. Returns how many rows were archived.
func (s *Store) ArchiveExpiredEphemeralProjects(ownerID string, days int) (int64, error) {
	if days <= 0 {
		return 0, nil
	}
	now := time.Now().Unix()
	cutoff := now - int64(days)*24*60*60
	query := `
		UPDATE projects SET archived = 1, updated_at = ?
		WHERE ephemeral = 1 AND archived = 0
		  AND MAX(COALESCE((SELECT MAX(m.created_at) FROM messages m
		                     WHERE m.project_id = projects.id AND m.role IN ('user', 'assistant')), 0),
		          COALESCE(updated_at, 0)) < ?`
	args := []any{now, cutoff}
	if ownerID != "" {
		query += ` AND owner_id = ?`
		args = append(args, ownerID)
	}
	res, err := s.db.Exec(query, args...)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// UpdateProjectEphemeral flips a project's ephemeral flag. Clearing it keeps
// the project (and its files) past the ephemeral auto-archive window.
func (s *Store) UpdateProjectEphemeral(id string, ephemeral bool) error {
	v := 0
	if ephemeral {
		v = 1
	}
	_, err := s.db.Exec(`UPDATE projects SET ephemeral = ?, updated_at = ? WHERE id = ?`, v, now(), id)
	return err
}

// SetProjectArchived hides or restores a whole project (every session at once).
// Archiving is reversible, so nothing is deleted.
func (s *Store) SetProjectArchived(id string, archived bool) error {
	v := 0
	if archived {
		v = 1
	}
	_, err := s.db.Exec(`UPDATE projects SET archived = ?, updated_at = ? WHERE id = ?`, v, now(), id)
	return err
}

// ListArchivedProjects returns every archived project, newest first.
func (s *Store) ListArchivedProjects() ([]*Project, error) {
	return s.listProjects(`SELECT `+projectCols+` FROM projects WHERE archived = 1 ORDER BY updated_at DESC`, nil)
}

// ListArchivedProjectsByOwner returns a user's archived projects, newest first.
func (s *Store) ListArchivedProjectsByOwner(ownerID string) ([]*Project, error) {
	return s.listProjects(`SELECT `+projectCols+` FROM projects WHERE owner_id = ? AND archived = 1 ORDER BY updated_at DESC`, ownerID)
}

func (s *Store) listProjects(query string, arg any) ([]*Project, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if arg == nil {
		rows, err = s.db.Query(query)
	} else {
		rows, err = s.db.Query(query, arg)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*Project{}
	for rows.Next() {
		p, err := scanProject(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// DeleteProject removes a project and its messages, memories and snapshots.
func (s *Store) DeleteProject(id string) error {
	if _, err := s.db.Exec(`DELETE FROM messages WHERE project_id = ?`, id); err != nil {
		return err
	}
	if _, err := s.db.Exec(`DELETE FROM chat_sessions WHERE project_id = ?`, id); err != nil {
		return err
	}
	if _, err := s.db.Exec(`DELETE FROM memories WHERE project_id = ?`, id); err != nil {
		return err
	}
	if _, err := s.db.Exec(`DELETE FROM compaction_snapshots WHERE project_id = ?`, id); err != nil {
		return err
	}
	if _, err := s.db.Exec(`DELETE FROM pending_asks WHERE project_id = ?`, id); err != nil {
		return err
	}
	_, err := s.db.Exec(`DELETE FROM projects WHERE id = ?`, id)
	return err
}

// TouchProject bumps updated_at to now.
func (s *Store) TouchProject(id string) error {
	_, err := s.db.Exec(`UPDATE projects SET updated_at = ? WHERE id = ?`, now(), id)
	return err
}

// SetProjectRepoURL updates the repo_url column.
func (s *Store) SetProjectRepoURL(id, repoURL string) error {
	_, err := s.db.Exec(`UPDATE projects SET repo_url = NULLIF(?, ''), updated_at = ? WHERE id = ?`, repoURL, now(), id)
	return err
}

// ---- messages ----

// Message is a row of the messages table. Attachments holds the JSON-encoded
// attachment list of a user message (see agent.Attachment) — always empty for
// assistant and tool rows.
type Message struct {
	ID          int64
	ProjectID   string
	Role        string
	Content     string
	ToolJSON    string
	Model       string
	Reasoning   string
	Usage       string
	Attachments string
	CreatedAt   int64
}

// ErrUserRoleNeedsAuthor is returned when a caller tries to store a user-role
// message through AddMessage, which cannot say whether the reader wrote it.
// A user row is the only kind that appears on the reader's side of the
// transcript, so the author has to be part of the call: AddUserMessage for
// something they typed, AddInjectedMessage for anything the app wrote on their
// behalf. Before this split, a call site could (and one did) store a tool
// caption as a plain user message, and the transcript then showed it as theirs.
var ErrUserRoleNeedsAuthor = errors.New(`store: use AddUserMessage or AddInjectedMessage for role "user"`)

// ErrInjectedMessageNeedsMarker is returned when an injected user row is stored
// without the marker that identifies it as not the reader's.
var ErrInjectedMessageNeedsMarker = errors.New("store: an injected message needs a marker")

// RoleUser is the role whose rows belong to the reader's side of a transcript.
const RoleUser = "user"

// RoleNotice is a row the app writes to explain something the transcript did to
// itself — a compaction, say. It is shown as a block in the chat and is never
// sent to the model: it is the reader's context, not the conversation's.
const RoleNotice = "notice"

// AddMessage stores a non-user message: assistant replies, tool results, error
// rows, plan rows. User-role rows go through AddUserMessage or
// AddInjectedMessage, which record who wrote them.
func (s *Store) AddMessage(projectID, sessionID, role, content, toolJSON, model, reasoning, usage, attachments string) (int64, error) {
	if role == RoleUser {
		return 0, ErrUserRoleNeedsAuthor
	}
	return s.addMessage(projectID, sessionID, role, content, toolJSON, model, reasoning, usage, attachments)
}

// AddUserMessage stores a message the reader typed. It is the only way to
// persist a row that will render on their side of the transcript, and it
// deliberately cannot carry a marker.
func (s *Store) AddUserMessage(projectID, sessionID, content, model, attachments string) (int64, error) {
	return s.addMessage(projectID, sessionID, RoleUser, content, "", model, "", "", attachments)
}

// AddInjectedMessage stores a user-role row the app wrote on the reader's
// behalf: a tool caption (screenshot_app), a message steered into a running
// turn, or a finished background command's output. The marker is required and
// persisted in tool_json, and it is what keeps the row off the reader's side
// after a reload as well as while it is live.
func (s *Store) AddInjectedMessage(projectID, sessionID, content, marker, model, attachments string) (int64, error) {
	if strings.TrimSpace(marker) == "" {
		return 0, ErrInjectedMessageNeedsMarker
	}
	return s.addMessage(projectID, sessionID, RoleUser, content, marker, model, "", "", attachments)
}

func (s *Store) addMessage(projectID, sessionID, role, content, toolJSON, model, reasoning, usage, attachments string) (int64, error) {
	res, err := s.db.Exec(`INSERT INTO messages (project_id, session_id, role, content, tool_json, model, reasoning, usage, attachments, created_at)
		VALUES (?, NULLIF(?, ''), ?, ?, NULLIF(?, ''), NULLIF(?, ''), NULLIF(?, ''), NULLIF(?, ''), NULLIF(?, ''), ?)`,
		projectID, sessionID, role, content, toolJSON, model, reasoning, usage, attachments, now())
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// SetMessageCheckpoint stamps a turn's user message with the git checkpoint
// hash (the post-turn snapshot commit), linking chat history to a specific
// revision the user can revert to.
func (s *Store) SetMessageCheckpoint(id int64, hash string) error {
	if hash == "" {
		return nil
	}
	_, err := s.db.Exec(`UPDATE messages SET checkpoint = ? WHERE id = ?`, hash, id)
	return err
}

// LatestUserMessageID returns the newest user message in a session, used to
// attach the checkpoint hash after a turn completes.
func (s *Store) LatestUserMessageID(projectID, sessionID string) (int64, error) {
	var id int64
	err := s.db.QueryRow(`SELECT id FROM messages WHERE project_id = ? AND session_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1`, projectID, sessionID).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	return id, err
}

const (
	VercelDeployBuilding = "BUILDING"
	VercelDeployReady    = "READY"
	VercelDeployError    = "ERROR"
	VercelDeployCanceled = "CANCELED"
)

// VercelDeploy is one persisted deployment attempt. Deployments start as
// BUILDING, then settle into a terminal state; rows survive server restarts
// so the UI never loses an in-flight (or interrupted) deploy.
type VercelDeploy struct {
	ID           string
	ProjectID    string
	UserID       string
	State        string
	Error        string
	DeploymentID string
	URL          string
	Target       string
	CreatedAt    int64
	UpdatedAt    int64
}

// CreateVercelDeploy records a deploy attempt as BUILDING.
func (s *Store) CreateVercelDeploy(id, projectID, userID, target string) error {
	now := time.Now().Unix()
	_, err := s.db.Exec(`INSERT INTO vercel_deploys (id, project_id, user_id, state, target, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		id, projectID, userID, VercelDeployBuilding, target, now, now)
	return err
}

// UpdateVercelDeploy settles a deploy into its terminal state with whatever
// the Vercel API reported (deployment id/url or the error text).
func (s *Store) UpdateVercelDeploy(id, state, errText, deploymentID, url string) error {
	_, err := s.db.Exec(`UPDATE vercel_deploys SET state = ?, error = ?, deployment_id = ?, url = ?, updated_at = ? WHERE id = ?`,
		state, errText, deploymentID, url, time.Now().Unix(), id)
	return err
}

// LatestVercelDeploy returns the most recent deploy row for a project+user,
// or nil when there is none. Used to resurrect deploy status after a restart.
func (s *Store) LatestVercelDeploy(projectID, userID string) (*VercelDeploy, error) {
	row := s.db.QueryRow(`SELECT id, project_id, user_id, state, COALESCE(error,''), COALESCE(deployment_id,''), COALESCE(url,''), COALESCE(target,''), created_at, updated_at
		FROM vercel_deploys WHERE project_id = ? AND user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`, projectID, userID)
	var d VercelDeploy
	err := row.Scan(&d.ID, &d.ProjectID, &d.UserID, &d.State, &d.Error, &d.DeploymentID, &d.URL, &d.Target, &d.CreatedAt, &d.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &d, nil
}

// FailInterruptedVercelDeploys marks every still-building deploy as ERROR
// with the given reason — called once at startup, since a process that died
// mid-deploy can never finish its in-flight uploads.
func (s *Store) FailInterruptedVercelDeploys(reason string) error {
	_, err := s.db.Exec(`UPDATE vercel_deploys SET state = ?, error = ?, updated_at = ? WHERE state = ?`,
		VercelDeployError, reason, time.Now().Unix(), VercelDeployBuilding)
	return err
}

// CompactionSnapshot is a non-visible summary covering messages through an ID.
type CompactionSnapshot struct {
	ProjectID        string
	SessionID        string
	Summary          string
	CoveredMessageID int64
	CreatedAt        int64
}

// GetCompactionSnapshot returns the latest snapshot for a chat session.
func (s *Store) GetCompactionSnapshot(projectID, sessionID string) (*CompactionSnapshot, error) {
	var c CompactionSnapshot
	err := s.db.QueryRow(`SELECT project_id, session_id, summary, covered_message_id, created_at FROM compaction_snapshots WHERE project_id = ? AND session_id = ?`, projectID, sessionID).
		Scan(&c.ProjectID, &c.SessionID, &c.Summary, &c.CoveredMessageID, &c.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return &c, err
}

// SaveCompactionSnapshot replaces the chat session's non-visible transcript
// summary.
func (s *Store) SaveCompactionSnapshot(projectID, sessionID, summary string, coveredMessageID int64) error {
	_, err := s.db.Exec(`INSERT INTO compaction_snapshots (project_id, session_id, summary, covered_message_id, created_at) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(project_id, session_id) DO UPDATE SET summary = excluded.summary, covered_message_id = excluded.covered_message_id, created_at = excluded.created_at`,
		projectID, sessionID, summary, coveredMessageID, now())
	return err
}

// MergeContinuedTurn folds a continued assistant reply back into the partial
// it continued from: content and reasoning are concatenated, the continuation
// message's usage moves to the partial, and both the continuation and the
// error row that followed the partial are deleted. Returns the partial's id.
func (s *Store) MergeContinuedTurn(projectID, sessionID string, partialID int64) (int64, error) {
	partial, err := s.GetMessage(projectID, partialID)
	if err != nil {
		return 0, err
	}
	rows, err := s.db.Query(`SELECT id, role, content, reasoning, usage FROM messages
		WHERE project_id = ? AND session_id = ? AND id > ? ORDER BY id`, projectID, sessionID, partialID)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	var contID, errID int64
	var contContent, contReasoning, contUsage string
	for rows.Next() {
		var id int64
		var role, content string
		var reasoning, usage sql.NullString
		if err := rows.Scan(&id, &role, &content, &reasoning, &usage); err != nil {
			return 0, err
		}
		// The turn may have done tool rounds after the partial — the final
		// assistant message carries the continuation text; the last error
		// row is the one to drop.
		if role == "assistant" {
			contID = id
			contContent, contReasoning, contUsage = content, reasoning.String, usage.String
		} else if role == "error" {
			errID = id
		}
	}
	if contID == 0 {
		return 0, ErrNotFound
	}
	content := partial.Content
	if contContent != "" {
		content = strings.TrimRight(content, "\n") + "\n\n" + strings.TrimSpace(contContent)
	}
	reasoning := strings.TrimRight(partial.Reasoning, "\n")
	if contReasoning != "" {
		reasoning += "\n" + strings.TrimSpace(contReasoning)
	}
	usage := partial.Usage
	if usage == "" {
		usage = contUsage
	}
	if _, err := s.db.Exec(`UPDATE messages SET content = ?, reasoning = ?, usage = ? WHERE id = ?`,
		content, reasoning, usage, partialID); err != nil {
		return 0, err
	}
	if _, err := s.db.Exec(`DELETE FROM messages WHERE id IN (?, ?)`, contID, errID); err != nil {
		return 0, err
	}
	return partialID, nil
}

// DeleteMessagesAfter removes every message with id greater than id within a
// chat session. Chat retry uses it to drop the aborted turn following the
// last user message.
func (s *Store) DeleteMessagesAfter(projectID, sessionID string, id int64) error {
	_, err := s.db.Exec(`DELETE FROM messages WHERE project_id = ? AND session_id = ? AND id > ?`, projectID, sessionID, id)
	return err
}

// DeleteErrorMessages drops the persisted failure rows of a session. A new
// message after a failure means the user moved on, so the error stops being
// part of the transcript instead of sitting there forever.
func (s *Store) DeleteErrorMessages(projectID, sessionID string) (int64, error) {
	res, err := s.db.Exec(`DELETE FROM messages WHERE project_id = ? AND session_id = ? AND role = 'error'`, projectID, sessionID)
	if err != nil {
		return 0, err
	}
	n, _ := res.RowsAffected()
	return n, nil
}

// ---- chat sessions ----

// ChatSession is one chat thread of a project.
type ChatSession struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	CreatedAt int64  `json:"createdAt"`
	Archived  bool   `json:"archived"`
	// LastTurnAt is when the agent last finished a turn here, 0 if it never has.
	// The dashboard shows this instead of CreatedAt: for a session that has been
	// used for weeks, when it was created says nothing about when it was last
	// worked in.
	LastTurnAt int64 `json:"lastTurnAt"`
}

// ListSessions returns a project's chat sessions, oldest first.
func (s *Store) ListSessions(projectID string) ([]ChatSession, error) {
	rows, err := s.db.Query(`
		SELECT s.id, s.name, s.created_at, s.archived,
		       COALESCE((SELECT MAX(m.created_at) FROM messages m
		                  WHERE m.session_id = s.id AND m.role = 'assistant'), 0)
		  FROM chat_sessions s WHERE s.project_id = ? ORDER BY s.created_at, s.id`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ChatSession{}
	for rows.Next() {
		var cs ChatSession
		var arch int
		if err := rows.Scan(&cs.ID, &cs.Name, &cs.CreatedAt, &arch, &cs.LastTurnAt); err != nil {
			return nil, err
		}
		cs.Archived = arch != 0
		out = append(out, cs)
	}
	return out, rows.Err()
}

// CreateChatSession adds a chat session. Empty names are auto-numbered with a
// strictly increasing per-project counter ("Session 1", "Session 2", …) that
// never reuses numbers — deleting or archiving sessions does not make a new
// session pick an old name.
func (s *Store) CreateChatSession(projectID, name string) (ChatSession, error) {
	if strings.TrimSpace(name) == "" {
		var n int
		if err := s.db.QueryRow(`UPDATE projects SET session_seq = session_seq + 1 WHERE id = ? RETURNING session_seq`, projectID).Scan(&n); err != nil {
			return ChatSession{}, err
		}
		name = fmt.Sprintf("Session %d", n)
	}
	cs := ChatSession{ID: NewID(), Name: name, CreatedAt: now()}
	if _, err := s.db.Exec(`INSERT INTO chat_sessions (id, project_id, name, created_at) VALUES (?, ?, ?, ?)`,
		cs.ID, projectID, cs.Name, cs.CreatedAt); err != nil {
		return ChatSession{}, err
	}
	return cs, nil
}

// ForkChatSession copies a session's transcript into a new session, leaving the
// original untouched so the user can take the conversation in another
// direction. An empty name becomes "<source> (fork)".
//
// The copy carries the messages (ids are fresh, order and timestamps are
// preserved) and the compaction snapshot, whose covered message id is remapped
// to the copy's matching row. The durable harness conversation is not copied
// here — only the sidecar can fork that, so the server does it and records the
// result.
func (s *Store) ForkChatSession(projectID, sessionID, name string) (ChatSession, error) {
	var srcName string
	err := s.db.QueryRow(`SELECT name FROM chat_sessions WHERE id = ? AND project_id = ?`, sessionID, projectID).Scan(&srcName)
	if errors.Is(err, sql.ErrNoRows) {
		return ChatSession{}, ErrNotFound
	}
	if err != nil {
		return ChatSession{}, err
	}
	if strings.TrimSpace(name) == "" {
		name = srcName + " (fork)"
	}
	tx, err := s.db.Begin()
	if err != nil {
		return ChatSession{}, err
	}
	defer tx.Rollback()
	cs := ChatSession{ID: NewID(), Name: name, CreatedAt: now()}
	if _, err := tx.Exec(`INSERT INTO chat_sessions (id, project_id, name, created_at) VALUES (?, ?, ?, ?)`,
		cs.ID, projectID, cs.Name, cs.CreatedAt); err != nil {
		return ChatSession{}, err
	}
	if _, err := tx.Exec(`INSERT INTO messages (project_id, session_id, role, content, tool_json, model, reasoning, usage, attachments, checkpoint, created_at)
		SELECT project_id, ?, role, content, tool_json, model, reasoning, usage, attachments, checkpoint, created_at
		FROM messages WHERE project_id = ? AND session_id = ? ORDER BY id`, cs.ID, projectID, sessionID); err != nil {
		return ChatSession{}, err
	}
	// A compaction summary is part of what the fork starts from. Its covered
	// message id belongs to the source session, so translate it by position: the
	// copy preserved order, so the same message sits at the same offset.
	var summary string
	var covered, snapAt int64
	snapErr := tx.QueryRow(`SELECT summary, covered_message_id, created_at FROM compaction_snapshots WHERE project_id = ? AND session_id = ?`,
		projectID, sessionID).Scan(&summary, &covered, &snapAt)
	if snapErr == nil {
		var offset int64
		if err := tx.QueryRow(`SELECT COUNT(*) FROM messages WHERE project_id = ? AND session_id = ? AND id <= ?`,
			projectID, sessionID, covered).Scan(&offset); err != nil {
			return ChatSession{}, err
		}
		if offset > 0 {
			var newCovered int64
			if err := tx.QueryRow(`SELECT id FROM messages WHERE project_id = ? AND session_id = ? ORDER BY id LIMIT 1 OFFSET ?`,
				projectID, cs.ID, offset-1).Scan(&newCovered); err != nil {
				return ChatSession{}, err
			}
			if _, err := tx.Exec(`INSERT INTO compaction_snapshots (project_id, session_id, summary, covered_message_id, created_at) VALUES (?, ?, ?, ?, ?)`,
				projectID, cs.ID, summary, newCovered, snapAt); err != nil {
				return ChatSession{}, err
			}
		}
	} else if !errors.Is(snapErr, sql.ErrNoRows) {
		return ChatSession{}, snapErr
	}
	if err := tx.Commit(); err != nil {
		return ChatSession{}, err
	}
	return cs, nil
}

// HarnessConversationID is the pi-durable conversation backing a chat session,
// empty when the session has never run a turn on the pi harness.
func (s *Store) HarnessConversationID(projectID, sessionID string) (string, error) {
	var id sql.NullString
	err := s.db.QueryRow(`SELECT harness_conversation_id FROM chat_sessions WHERE id = ? AND project_id = ?`, sessionID, projectID).Scan(&id)
	if err != nil {
		return "", err
	}
	return id.String, nil
}

// SetHarnessConversationID records which pi-durable conversation backs a chat
// session, so a later turn (or a restarted sidecar) rejoins it instead of
// minting a new one.
func (s *Store) SetHarnessConversationID(projectID, sessionID, conversationID string) error {
	_, err := s.db.Exec(`UPDATE chat_sessions SET harness_conversation_id = ? WHERE id = ? AND project_id = ?`, conversationID, sessionID, projectID)
	return err
}

// RenameChatSession renames one of the project's chat sessions.
func (s *Store) RenameChatSession(projectID, sessionID, name string) error {
	_, err := s.db.Exec(`UPDATE chat_sessions SET name = ? WHERE id = ? AND project_id = ?`, name, sessionID, projectID)
	return err
}

// ArchiveChatSession marks a chat session archived (hidden from the switcher
// but still present with its history).
func (s *Store) ArchiveChatSession(projectID, sessionID string) error {
	_, err := s.db.Exec(`UPDATE chat_sessions SET archived = 1 WHERE id = ? AND project_id = ?`, sessionID, projectID)
	return err
}

// UnarchiveChatSession restores an archived chat session to the active list.
func (s *Store) UnarchiveChatSession(projectID, sessionID string) error {
	_, err := s.db.Exec(`UPDATE chat_sessions SET archived = 0 WHERE id = ? AND project_id = ?`, sessionID, projectID)
	return err
}

// DeleteChatSession deletes a chat session and its messages from a project.
func (s *Store) DeleteChatSession(projectID, sessionID string) error {
	if _, err := s.db.Exec(`DELETE FROM messages WHERE project_id = ? AND session_id = ?`, projectID, sessionID); err != nil {
		return err
	}
	_, err := s.db.Exec(`DELETE FROM chat_sessions WHERE id = ? AND project_id = ?`, sessionID, projectID)
	return err
}

// EnsureDefaultSession returns the project's first chat session, creating
// "Session 1" (and claiming any pre-session messages for it) when the project
// has none yet.
func (s *Store) EnsureDefaultSession(projectID string) (ChatSession, error) {
	sessions, err := s.ListSessions(projectID)
	if err != nil {
		return ChatSession{}, err
	}
	if len(sessions) > 0 {
		return sessions[0], nil
	}
	cs, err := s.CreateChatSession(projectID, "")
	if err != nil {
		return ChatSession{}, err
	}
	if _, err := s.db.Exec(`UPDATE messages SET session_id = ? WHERE project_id = ? AND session_id IS NULL`, cs.ID, projectID); err != nil {
		return ChatSession{}, err
	}
	return cs, nil
}

// Memory is one fact the agent saved for a project. Category is one of
// preference|episodic|fact|plan. Importance >= 2 pins the memory (never
// decays); lower importance fades 0.1 per day since last access, and a faded,
// long-unused memory is deleted lazily on the next read.
type Memory struct {
	ID           int64   `json:"id"`
	Content      string  `json:"content"`
	Enabled      bool    `json:"enabled"`
	CreatedAt    int64   `json:"createdAt"`
	Category     string  `json:"category"`
	Importance   float64 `json:"importance"`
	LastAccessed int64   `json:"lastAccessed"`
	AccessCount  int     `json:"accessCount"`
	// Tags are a comma-separated list of short technical labels. They are
	// embedded separately from the content and are a strong retrieval signal:
	// a tag hit is deliberate in a way that a word appearing in prose is not.
	Tags string `json:"tags,omitempty"`
	// Embedding is the packed float32 vector. It is never sent to the client —
	// it is kilobytes per row and means nothing outside the ranker — and is only
	// populated by the methods that need it.
	Embedding      []float32 `json:"-"`
	EmbeddingModel string    `json:"-"`
}

// encodeVector packs a vector little-endian for BLOB storage. A nil or empty
// vector encodes to nil, which the column stores as NULL.
func encodeVector(v []float32) []byte {
	if len(v) == 0 {
		return nil
	}
	b := make([]byte, len(v)*4)
	for i, f := range v {
		binary.LittleEndian.PutUint32(b[i*4:], math.Float32bits(f))
	}
	return b
}

// decodeVector unpacks a stored vector. A nil blob (a memory written before an
// embedding provider was configured) decodes to nil, which the ranker reads as
// "not comparable".
func decodeVector(b []byte) []float32 {
	if len(b) == 0 || len(b)%4 != 0 {
		return nil
	}
	v := make([]float32, len(b)/4)
	for i := range v {
		v[i] = math.Float32frombits(binary.LittleEndian.Uint32(b[i*4:]))
	}
	return v
}

// AddMemory stores a memory for a project and returns its id.
func (s *Store) AddMemory(projectID, content, category string, importance float64) (int64, error) {
	if category == "" {
		category = "fact"
	}
	if importance <= 0 {
		importance = 1
	}
	res, err := s.db.Exec(`INSERT INTO memories (project_id, content, category, importance, created_at) VALUES (?, ?, ?, ?, ?)`,
		projectID, content, category, importance, now())
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// EffectiveImportance computes a memory's current weight: pinned memories
// (importance >= 2) never decay; everything else fades 0.1 per day since its
// last access (creation date when never accessed), floored at 0.
func EffectiveImportance(m Memory, at time.Time) float64 {
	if m.Importance >= 2 {
		return m.Importance
	}
	ref := time.Unix(m.LastAccessed, 0)
	if m.LastAccessed == 0 {
		ref = time.Unix(m.CreatedAt, 0)
	}
	days := at.Sub(ref).Hours() / 24
	eff := m.Importance - 0.1*days
	if eff < 0 {
		eff = 0
	}
	return eff
}

// ListMemories returns a project's memories oldest first, with decay applied:
// faded (effective importance < 0.2) memories unused for over 30 days are
// dropped lazily, and all returned entries carry their effective importance
// so ranking can use it without mutating.
func (s *Store) ListMemories(projectID string) ([]Memory, error) {
	rows, err := s.db.Query(`SELECT id, content, enabled, category, importance, last_accessed, access_count, created_at, tags FROM memories WHERE project_id = ? ORDER BY id`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	now := time.Now()
	var out []Memory
	var stale []int64
	for rows.Next() {
		var m Memory
		var enabled int
		if err := rows.Scan(&m.ID, &m.Content, &enabled, &m.Category, &m.Importance, &m.LastAccessed, &m.AccessCount, &m.CreatedAt, &m.Tags); err != nil {
			return nil, err
		}
		m.Enabled = enabled != 0
		m.Importance = EffectiveImportance(m, now)
		if m.Importance < 0.2 && m.LastAccessed > 0 && now.Sub(time.Unix(m.LastAccessed, 0)) > 30*24*time.Hour {
			stale = append(stale, m.ID)
			continue
		}
		out = append(out, m)
	}
	if len(stale) > 0 {
		s.db.Exec(`DELETE FROM memories WHERE id = ?`, stale[0])
		for _, id := range stale[1:] {
			s.db.Exec(`DELETE FROM memories WHERE id = ?`, id)
		}
	}
	return out, rows.Err()
}

// TouchMemory records a retrieval: bumps last_access and the access count so
// frequently-used memories rank higher over time.
func (s *Store) TouchMemory(id int64) error {
	_, err := s.db.Exec(`UPDATE memories SET last_accessed = ?, access_count = access_count + 1 WHERE id = ?`, now(), id)
	return err
}

// SetMemoryTags rewrites a memory's tag list.
func (s *Store) SetMemoryTags(id int64, tags string) error {
	_, err := s.db.Exec(`UPDATE memories SET tags = ? WHERE id = ?`, tags, id)
	return err
}

// SetMemoryEmbedding stores a memory's vector and the model that produced it.
// The model is recorded so a provider or model change can be detected later:
// vectors from two different models are not comparable, and comparing them
// yields meaningless similarities rather than an error.
func (s *Store) SetMemoryEmbedding(id int64, model string, vec []float32) error {
	_, err := s.db.Exec(`UPDATE memories SET embedding = ?, embedding_model = ? WHERE id = ?`,
		encodeVector(vec), model, id)
	return err
}

// MemoryVectors returns id -> vector for every memory in a project that has one.
// It is a separate query from ListMemories so the memories page and the prompt
// injection path do not carry kilobytes of vectors they never read.
func (s *Store) MemoryVectors(projectID string) (map[int64][]float32, error) {
	rows, err := s.db.Query(`SELECT id, embedding FROM memories WHERE project_id = ? AND embedding IS NOT NULL`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64][]float32{}
	for rows.Next() {
		var id int64
		var blob []byte
		if err := rows.Scan(&id, &blob); err != nil {
			return nil, err
		}
		if v := decodeVector(blob); v != nil {
			out[id] = v
		}
	}
	return out, rows.Err()
}

// MemoriesMissingEmbeddings returns the ids of a project's memories that have no
// vector, or whose vector came from a different model than the one configured
// now. It is what the backfill walks: memories written before an embedding
// provider existed are otherwise never searchable.
func (s *Store) MemoriesMissingEmbeddings(projectID, model string) ([]int64, error) {
	rows, err := s.db.Query(`SELECT id FROM memories
		 WHERE project_id = ? AND (embedding IS NULL OR embedding_model <> ?)`, projectID, model)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// MemoryContent returns one memory's content, used by the backfill to embed it.
func (s *Store) MemoryContent(id int64) (string, error) {
	var content string
	err := s.db.QueryRow(`SELECT content FROM memories WHERE id = ?`, id).Scan(&content)
	return content, err
}

// SetLastAccessed rewrites a memory's last_accessed timestamp (used by the
// decay tests to simulate disuse).
func (s *Store) SetLastAccessed(id int64, unix int64) error {
	_, err := s.db.Exec(`UPDATE memories SET last_accessed = ? WHERE id = ?`, unix, id)
	return err
}

// GetPlan returns the project's active plan JSON and whether one exists.
func (s *Store) GetPlan(projectID string) (string, bool, error) {
	var plan string
	err := s.db.QueryRow(`SELECT plan_json FROM plans WHERE project_id = ?`, projectID).Scan(&plan)
	if err == sql.ErrNoRows {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return plan, true, nil
}

// QueuedMessage is one chat message waiting behind an active run — or left
// over from one that failed. The queue is persisted so a provider failure, a
// server restart or a long absence cannot drop messages the user already
// sent: they are re-queued when the session runs again.
type QueuedMessage struct {
	ID          string
	Text        string
	Attachments string // agent.MarshalAttachments JSON, "[]" when none
	Steer       bool
	Held        bool
	Position    int
	QueuedAt    int64
}

// SaveQueuedMessages replaces the persisted queue of one session, in one
// transaction, so a partial write can never duplicate or reorder entries.
func (s *Store) SaveQueuedMessages(projectID, sessionID string, rows []QueuedMessage) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM queued_messages WHERE project_id = ? AND session_id = ?`, projectID, sessionID); err != nil {
		return err
	}
	for _, r := range rows {
		atts := r.Attachments
		if atts == "" {
			atts = "[]"
		}
		if _, err := tx.Exec(`INSERT INTO queued_messages (id, project_id, session_id, text, attachments, steer, held, position, queued_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			r.ID, projectID, sessionID, r.Text, atts, boolInt(r.Steer), boolInt(r.Held), r.Position, r.QueuedAt); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// ListQueuedMessages returns the persisted queue of one session, in order.
func (s *Store) ListQueuedMessages(projectID, sessionID string) ([]QueuedMessage, error) {
	rows, err := s.db.Query(`SELECT id, text, attachments, steer, held, position, queued_at
		FROM queued_messages WHERE project_id = ? AND session_id = ? ORDER BY position, id`, projectID, sessionID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []QueuedMessage{}
	for rows.Next() {
		var m QueuedMessage
		var steer, held int
		if err := rows.Scan(&m.ID, &m.Text, &m.Attachments, &steer, &held, &m.Position, &m.QueuedAt); err != nil {
			return nil, err
		}
		m.Steer = steer != 0
		m.Held = held != 0
		out = append(out, m)
	}
	return out, rows.Err()
}

// DeleteQueuedMessage removes one persisted message; it reports whether a row
// was actually removed, which is what makes a client re-send idempotent.
func (s *Store) DeleteQueuedMessage(projectID, sessionID, id string) (bool, error) {
	res, err := s.db.Exec(`DELETE FROM queued_messages WHERE project_id = ? AND session_id = ? AND id = ?`, projectID, sessionID, id)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	return n > 0, nil
}

// InsertQueuedMessage writes one message into the persisted queue and leaves
// the rest of it alone. A resume attempt that could not start its turn puts the
// message back this way: SaveQueuedMessages replaces the whole queue, so it
// would wipe anything that was queued while the attempt was in flight.
func (s *Store) InsertQueuedMessage(projectID, sessionID string, row QueuedMessage) error {
	atts := row.Attachments
	if atts == "" {
		atts = "[]"
	}
	_, err := s.db.Exec(`INSERT OR REPLACE INTO queued_messages (id, project_id, session_id, text, attachments, steer, held, position, queued_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		row.ID, projectID, sessionID, row.Text, atts, boolInt(row.Steer), boolInt(row.Held), row.Position, row.QueuedAt)
	return err
}

// Upload is a file the client sent ahead of the message it belongs to. The
// composer uploads on attach, so a large file is already stored by the time the
// user sends: the chat request then references it by id instead of carrying
// megabytes of base64 through the turn request (which is where a message used
// to be lost when the connection dropped mid-upload).
type Upload struct {
	ID        string
	ProjectID string
	SessionID string
	Name      string
	MIME      string
	Kind      string
	Content   string
	Size      int64
	CreatedAt int64
}

// SaveUpload stores one uploaded file.
func (s *Store) SaveUpload(u *Upload) error {
	_, err := s.db.Exec(`INSERT OR REPLACE INTO uploads (id, project_id, session_id, name, mime, kind, content, size, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		u.ID, u.ProjectID, u.SessionID, u.Name, u.MIME, u.Kind, u.Content, u.Size, u.CreatedAt)
	return err
}

// ListUploads returns the uploads among ids that belong to the project, in the
// order they were given (an upload the user removed is simply absent).
func (s *Store) ListUploads(projectID string, ids []string) ([]*Upload, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")
	args := make([]any, 0, len(ids)+1)
	args = append(args, projectID)
	for _, id := range ids {
		args = append(args, id)
	}
	rows, err := s.db.Query(`SELECT id, project_id, session_id, name, mime, kind, content, size, created_at
		FROM uploads WHERE project_id = ? AND id IN (`+placeholders+`)`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	found := map[string]*Upload{}
	for rows.Next() {
		u := &Upload{}
		if err := rows.Scan(&u.ID, &u.ProjectID, &u.SessionID, &u.Name, &u.MIME, &u.Kind, &u.Content, &u.Size, &u.CreatedAt); err != nil {
			return nil, err
		}
		found[u.ID] = u
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]*Upload, 0, len(found))
	for _, id := range ids {
		if u, ok := found[id]; ok {
			out = append(out, u)
		}
	}
	return out, nil
}

// DeleteUploads drops uploads once a message has taken them over, or when the
// user removes the chip.
func (s *Store) DeleteUploads(projectID string, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")
	args := make([]any, 0, len(ids)+1)
	args = append(args, projectID)
	for _, id := range ids {
		args = append(args, id)
	}
	_, err := s.db.Exec(`DELETE FROM uploads WHERE project_id = ? AND id IN (`+placeholders+`)`, args...)
	return err
}

// PruneUploads deletes uploads older than the cutoff: a file attached and never
// sent would otherwise sit in the database forever.
func (s *Store) PruneUploads(cutoff int64) (int64, error) {
	res, err := s.db.Exec(`DELETE FROM uploads WHERE created_at < ?`, cutoff)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// SetPlan upserts the project's active plan.
func (s *Store) SetPlan(projectID, planJSON string) error {
	_, err := s.db.Exec(`INSERT INTO plans (project_id, plan_json, updated_at) VALUES (?, ?, ?)
		ON CONFLICT(project_id) DO UPDATE SET plan_json = excluded.plan_json, updated_at = excluded.updated_at`,
		projectID, planJSON, now())
	return err
}

// SetMemoryEnabled toggles a memory without deleting it, or ErrNotFound.
func (s *Store) SetMemoryEnabled(projectID string, id int64, enabled bool) error {
	res, err := s.db.Exec(`UPDATE memories SET enabled = ? WHERE project_id = ? AND id = ?`, enabled, projectID, id)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// DeleteMemory removes one memory, or returns ErrNotFound.
func (s *Store) DeleteMemory(projectID string, id int64) error {
	res, err := s.db.Exec(`DELETE FROM memories WHERE project_id = ? AND id = ?`, projectID, id)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// UpdateMemory rewrites a memory's content, or returns ErrNotFound.
func (s *Store) UpdateMemory(projectID string, id int64, content string) error {
	res, err := s.db.Exec(`UPDATE memories SET content = ? WHERE project_id = ? AND id = ?`, content, projectID, id)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// GetMessage returns the message with the given id for a project, or
// ErrNotFound when it does not exist.
func (s *Store) GetMessage(projectID string, id int64) (*Message, error) {
	m, err := scanMessage(s.db.QueryRow(`SELECT id, project_id, role, content, tool_json, model, reasoning, usage, attachments, created_at
		FROM messages WHERE project_id = ? AND id = ?`, projectID, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return m, err
}

// GetMessageInSession returns a message only when it belongs to both the
// project and session. History mutations must not use a project-wide id to
// cross into another session of the same project.
func (s *Store) GetMessageInSession(projectID, sessionID string, id int64) (*Message, error) {
	m, err := scanMessage(s.db.QueryRow(`SELECT id, project_id, role, content, tool_json, model, reasoning, usage, attachments, created_at
		FROM messages WHERE project_id = ? AND session_id = ? AND id = ?`, projectID, sessionID, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return m, err
}

// UpdateMessageContent rewrites a message's content, or returns ErrNotFound
// when no such message exists for the project.
func (s *Store) UpdateMessageContent(projectID string, id int64, content string) error {
	res, err := s.db.Exec(`UPDATE messages SET content = ? WHERE project_id = ? AND id = ?`, content, projectID, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// LastUserMessage returns the most recent user message of a project, or
// ErrNotFound when the project has none.
func (s *Store) LastUserMessage(projectID, sessionID string) (*Message, error) {
	m, err := scanMessage(s.db.QueryRow(`SELECT id, project_id, role, content, tool_json, model, reasoning, usage, attachments, created_at
		FROM messages WHERE project_id = ? AND session_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1`, projectID, sessionID))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return m, err
}

func scanMessage(row scanner) (*Message, error) {
	var m Message
	var toolJSON, model, reasoning, usage, attachments sql.NullString
	if err := row.Scan(&m.ID, &m.ProjectID, &m.Role, &m.Content, &toolJSON, &model, &reasoning, &usage, &attachments, &m.CreatedAt); err != nil {
		return nil, err
	}
	m.ToolJSON = toolJSON.String
	m.Model = model.String
	m.Reasoning = reasoning.String
	m.Usage = usage.String
	m.Attachments = attachments.String
	return &m, nil
}

// ListMessages returns a project's messages in insertion order.
func (s *Store) ListMessages(projectID, sessionID string) ([]*Message, error) {
	rows, err := s.db.Query(`SELECT id, project_id, role, content, tool_json, model, reasoning, usage, attachments, created_at
		FROM messages WHERE project_id = ? AND session_id = ? ORDER BY id ASC`, projectID, sessionID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// ListMessagesPage returns one page of a session's messages, newest last. With
// beforeID > 0 only rows older than it are returned, so a client can walk
// backwards through the transcript a page at a time; hasMore reports whether
// anything older is left. limit <= 0 means "no limit" (the whole transcript).
//
// The chat UI loads the newest page first: the reply the user came back for is
// in the last few rows, and waiting for the whole history to serialise is what
// made a long chat feel slow to open.
func (s *Store) ListMessagesPage(projectID, sessionID string, beforeID int64, limit int) ([]*Message, bool, error) {
	if limit <= 0 && beforeID <= 0 {
		msgs, err := s.ListMessages(projectID, sessionID)
		return msgs, false, err
	}
	// Fetch one extra row to answer hasMore without a second query.
	want := limit + 1
	q := `SELECT id, project_id, role, content, tool_json, model, reasoning, usage, attachments, created_at
		FROM messages WHERE project_id = ? AND session_id = ?`
	args := []any{projectID, sessionID}
	if beforeID > 0 {
		q += ` AND id < ?`
		args = append(args, beforeID)
	}
	q += ` ORDER BY id DESC`
	if limit > 0 {
		q += ` LIMIT ?`
		args = append(args, want)
	}
	rows, err := s.db.Query(q, args...)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	out := []*Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, false, err
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	hasMore := false
	if limit > 0 && len(out) >= want {
		hasMore = true
		out = out[:limit]
	}
	// Rows came back newest-first; the transcript reads oldest-first.
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return out, hasMore, nil
}

// SessionLastMessageID reports the id of the newest message in a session (0
// when empty). The chat status poll compares it against what the client holds
// to decide whether the transcript actually needs re-fetching — a run that
// ended while the app was away changes it, and nothing else does.
func (s *Store) SessionLastMessageID(projectID, sessionID string) (int64, error) {
	var id *int64
	err := s.db.QueryRow(
		`SELECT MAX(id) FROM messages WHERE project_id = ? AND session_id = ?`,
		projectID, sessionID,
	).Scan(&id)
	if err != nil || id == nil {
		return 0, err
	}
	return *id, nil
}

// SessionMessageCount reports how many messages a session holds. It answers the
// one question the empty-session cleanup asks without loading the transcript.
func (s *Store) SessionMessageCount(projectID, sessionID string) (int, error) {
	var n int
	err := s.db.QueryRow(
		`SELECT COUNT(*) FROM messages WHERE project_id = ? AND session_id = ?`,
		projectID, sessionID,
	).Scan(&n)
	return n, err
}
