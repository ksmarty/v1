# AGENTS.md

Guidance for AI agents working in this repository.

## Project overview

v1 is a self-hosted clone of v0 (v0.dev): chat with an AI and it builds real
web apps. It ships as one Docker container. Backend is Go, frontend is a
React SPA (Vite + TypeScript), both built into a single binary.

## Layout

- `cmd/v1/` — entrypoint; wires config → store → server.
- `internal/config/` — reads all env config once at startup (`Config` + `Load`).
- `internal/server/` — HTTP API routes, handlers, embedded `dist/` (built SPA).
- `internal/auth/` — multi-user auth: per-user accounts (bcrypt), sessions bound to a user, admin role, auth middleware (attaches the `*store.User` to the request context). The auth middleware protects `/api/*` and `/preview/*` (401 JSON) but serves the SPA shell + static assets publicly so unauthenticated browsers reach `/login` (password or OIDC); it still attaches the user to the context when a session exists. OIDC users carry an `oidc` flag on the `users` row (auto-set on OIDC sign-in) and can be granted admin via `V1_OIDC_ADMIN_EMAILS`; the Settings Auth page hides the password form for OIDC users (admins keep the OIDC config section). Settings are per-user (`user_settings` table) with a shared/global fallback — the server's `userSetting` helper layers them; instance-level keys (MCP, skills, providers cache, OAuth app credentials) stay global. Projects are strictly owner-scoped (`projects.owner_id`, 404 for non-owners); auth-disabled dev mode skips the ownership gate. An ephemeral project (`projects.ephemeral`, created via the New-project dialog's "Ephemeral" option) is a scratch chat: the dashboard groups these at the top, and a sweep (the dashboard list plus an hourly background job, scoped per owner) archives them once idle for the configured window — the per-user `ephemeral_archive_days` setting, default 1 day (24h), 0 disables auto-archive. Idle is the later of the last user/assistant message and `updated_at`, so sending a message extends the window. An ephemeral project can be made permanent (dashboard Keep button → `PATCH /api/projects/{id}` with `ephemeral:false`, which also clears `archived` and stops the sweep), and any project — ephemeral or not — can be archived whole (dashboard card menu → Archive project → `POST /api/projects/{id}/archive`, `projects.archived`; nothing is deleted, the dashboard's archived view lists them and unarchive restores — an ephemeral project is made permanent on restore, since it was archived for going idle and would be re-swept). The dashboard sorts each group's sessions by their last completed turn and the groups by their most recent session.
- `internal/llm/` — OpenAI-compatible client + models.dev provider catalog.
- `internal/mcp/` — remote MCP client + OAuth. OAuth lives in `internal/mcp/oauth.go` and `internal/server/handlers_mcp_oauth.go`: dynamic client registration records the exact `redirect_uri` used, and a server that only accepts loopback callbacks (Prismic) falls back to `http://127.0.0.1:<port>/api/auth/mcp/oauth/callback` and returns `manual: true` so the UI can paste the callback URL back to `POST /api/mcp/oauth/complete`; the browser callback is public under `/api/auth/` because the auth middleware would otherwise 401 the redirect before the state+PKCE exchange. `V1_MCP_REDIRECT_URI` pins the URI when deriving it from the request is wrong. In-flight authorization flows are persisted in settings (`mcp_oauth_flows`, 15m TTL, single-use) so a restart/update mid-flow still completes, starting a new flow never overwrites a working grant (only a successful exchange replaces it), refreshable grants stay labeled authorized in the UI, and grant load/refresh/save is serialized (`Server.mcpTokenMu`) so a rotated refresh token is not lost to concurrent calls.
- `internal/embed/` — memory embeddings: the provider client (`embed.go`), a
  pure-Go BERT-family encoder for the built-in provider (`bert.go`,
  `wordpiece.go`, `safetensors.go`, `native.go` — no ONNX, because v1 builds
  with `CGO_ENABLED=0`), and `Dims`/`DimsFor`. The encoder is verified against
  the Hugging Face reference: `native_parity_test.go` (needs
  `V1_EMBED_TEST_MODEL`) plus an offline golden-token-id test.
- `internal/agent/` — the built-in chat agent loop (SSE) and its file/preview
  tools. Reachable with `V1_HARNESS=go`; it is no longer the default.
- `internal/harness/` — supervises the pi-durable sidecar (newline-delimited
  JSON-RPC over a Unix socket) that runs chat turns by default: spawn, socket
  discovery, handshake, crash restarts, graceful shutdown. A session poisoned by
  a failed storage commit is self-healed: pi-durable answers every later call
  with "reopen it" and only a fresh process can reopen it, so the supervisor
  restarts the sidecar once and retries the call instead of leaving the chat
  dead until the container is restarted by hand. Go keeps the HTTP
  API, auth, store and tools; the sidecar calls back into Go (`host.call`) for
  every tool and approval. `V1_HARNESS=go` selects the built-in loop instead.
  The sidecar starts in the background so HTTP and the SPA come up without
  waiting on Node; a pi-mode chat turn waits for readiness (`waitHarness`) and
  never silently falls back to the Go loop. Startup failure is surfaced in
  `/api/healthz` (`harness: "error"`) and on the first turn.
- `sidecar/` — the pi-durable host itself (ESM, run by `node`): registers one
  host tool per v1 tool schema, streams `AgentEvent`s back over the socket, and
  owns the durable transcript. `make sidecar-deps` installs its dependencies,
  which a checkout needs before v1 can start. It installs a `pi.generation`
  continuation hook that re-prompts a round which ended with no visible text —
  only thinking, an empty response (e.g. right after a `remember` call), or the
  output limit — bounded per turn, so a reasoning model cannot silently stop
  the chat midway. Its `afterResponse` hook also promotes a tool call the
  provider ended with `length`/`stop` (not `toolUse`) back to a tool round,
  since pi-durable only runs a tool round for exactly `toolUse` — otherwise the
  call is committed and then dropped, which reads as the chat stopping right
  after the tool. Extensions load
  through the host: `create_extension` takes the source inline or a workspace
  `path`, and its result reports the extension's tools, sections and hooks;
  `list_extensions` reports every installed extension and what loaded, so an
  install is verifiable from the tool result. A verifier in the sidecar also
  reports cross-extension name conflicts (a tool name, section key or display
  title two extensions both claim, or a tool name that shadows a host tool):
  `create_extension` refuses a colliding extension, and the Extensions settings
  list shows a warning, instead of the last install silently winning. An
  extension's page lists its tools behind a View tools button, each rendered as
  a chat-style expandable card (name, description, display metadata) fed by the
  sidecar's `toolDetails` field on `GET /api/extensions`. An extension declares
  its settings as `text`, `checkbox`, `textarea` or `number` fields, rendered as
  a form on the extension page. Settings are configuration, not a code change,
  so they save on their own (`POST /api/extensions/settings`) without a version
  bump. An extension carries
  a required `version` and a one-line `changelog`: `create_extension` refuses a
  same-or-older version, both are stored and shown in the Extensions list, and
  the install/update result includes the changelog plus a source diff (rendered
  in chat by the `create_extension` display payload). The extension page shows
  read-only id, version and description plus the editable settings form; a
  single Edit button opens a screen for the source and description, then a
  version + changelog step before the final save. A matching `create_skill`
  tool writes `<data-dir>/skills/<id>/SKILL.md` and enables the skill, with the
  same required `version` + `changelog` and same-or-older refusal; its install
  summary (version, changelog, diff) renders as a skill card in chat. The agent sees a compact catalog of enabled skills and calls `use_skill` to load the full instructions. Bundled
  extensions are materialized into the extensions dir at startup; a copy the
  user has not edited is upgraded when v1 ships a new source (the last shipped
  hash is recorded in `.v1-builtins.json`), so a fix to a builtin reaches an
  existing install instead of staying stale. Tool exposure is per user
  (`tool_exposure`, Settings → Tool exposure): `all` (the default) sends every
  host and extension tool schema each turn; `search` exposes only the core host
  tools plus the eager `delegate`, and hides the project's MCP tools and the
  user's extension tools behind a sidecar `search_tools` tool. A match is
  returned with pi-durable's `control.addTools`, and the host records the
  revealed names per conversation so a later turn keeps them exposed. A tool
  call cut off by the output
  limit is dropped with an info event and a model-visible note (never
  silently), so the model switches to the path form instead of re-inlining.
  The JSON-RPC bridge caps one frame at 64 MB (`maxLine` in
  `internal/harness/rpc.go`, matching the sidecar's own send limit), and a frame
  past it costs one failed call, never the connection: the reader drains it
  without buffering, then fails the pending call (or answers the request with
  "response too large") using the id it recovers from the first 4 KB
  (`frameHead`/`dropOversizeFrame`). Closing instead restarted the sidecar and
  killed every other running turn with it. The watch snapshot is what used to
  blow past the cap: pi-durable ships the conversation's WHOLE transcript in it,
  images included, and Go ignores the entries — it keeps its own transcript — so
  `snapshotForBridge` in `sidecar/src/host.js` drops them and keeps only the
  count (`sidecar/test/snapshot.test.mjs`).
  The provider spec carries the model's output ceiling (models.dev
  `limit.output`) as `maxTokens`, so a reasoning model is not capped at the
  sidecar's 8192 fallback and cannot spend its whole window thinking; a turn
  that still ends with no visible text and no tool call errors instead of a
  silent `done`. INVARIANT: every entry in that spec carries the model's
  metadata, including the turn's own model — de-duplication is by id and the
  turn model is registered first, so a bare `{id}` entry shadows the catalog
  one it was meant to be joined with. pi-ai then treats a reasoning model as
  one that cannot think (it never asks for reasoning, so no thinking reaches
  the UI) and gives it the flat 8192 output budget, which such a model spends
  entirely on thinking before it calls a tool or answers — the chat shows a
  running turn and then nothing at all, live or after a reload. `v1` fills the
  metadata from its own catalog (the models.dev one served to the picker) and
  falls back to pi's (`pi-models.json`, written by the sidecar) for a model
  models.dev does not know; the sidecar's `modelDescriptor` does the same
  inheritance for a spec that arrives without `maxTokens`/`reasoning`
  (`omitempty` drops both), so a third-party spec cannot silently reintroduce
  the 8192 cap either.
  INVARIANT: a model a live conversation is configured with must stay resolvable
  in the runtime model store. `registerProvider` (`sidecar/src/provider.js`)
  UNIONS every model registered for the same provider key instead of replacing
  the provider's entry with the ensure's subset: an ensure carries only the
  turn's own model plus the client's configured list, and pi-durable resolves a
  conversation's model ref from that store on every round, so a wholesale
  replacement erased the models of every other chat on the same upstream — the
  next round failed with `Model <provider>/<modelId> is not available` (reason
  `no_model`) and a delegate child, which inherits its parent's ref, could not
  start at all, in a conversation that had been working moments earlier. The
  cache is per model store (`WeakMap`) and keyed by base URL + credential hash,
  so two entries for one upstream never share a catalog;
  `sidecar/test/provider.test.mjs` pins the union.
  A hook names its task as a string (e.g. `pi.generation`) because the extension
  file can't import pi-durable's task objects.
- `internal/store/` — SQLite (settings, sessions, projects, messages).
- `internal/preview/`, `internal/terminal/`, `internal/gitops/` — previews, terminals, GitHub.
- `internal/scaffold/` — project templates.
- `internal/skills/` — bundled agent skills and the SkillsMP marketplace. A
  bundled skill is materialized as `<data-dir>/skills/<id>/SKILL.md` like the
  extensions, and `RefreshBuiltins` upgrades an untouched copy at startup when
  v1 ships a new SKILL.md (the last shipped hash is recorded in
  `.v1-builtins.json`) while leaving a user-edited copy alone. `builtin.go`
  holds the bundled `v1-extensions` authoring skill, which documents the
  extension verifier's collision rules. Skills are installed by the agent with
  `create_skill` (version + changelog required, same-or-older refused) as well
  as from the Skills settings page and the SkillsMP marketplace. The Skills
  tab's New button starts a skill-authoring chat in the Skills project, the same
  shape as the Extensions tab's New (both use `NewAuthoringDialog`). The
  marketplace client speaks SkillsMP's v1 REST API —
  `GET /api/v1/skills/search?q=…&limit=…`, envelope `{success, data:{skills}}`,
  `V1_SKILLSMP_API_KEY` sent as a bearer token when set and anonymous (lower
  rate limits) otherwise. The original `/api/skills?search=…` was retired and
  Cloudflare now answers it with a 403 block page, which reached the user as a
  502 from `handleSkillsSearch` (`writeError(..., StatusBadGateway, ...)` on any
  search error). The payload names the repository as a tree URL in `githubUrl`,
  so `parseGitHubSource` recovers owner/repo/branch/path from it — install and
  preview both derive from that — and `parseGitHubURL` has to tolerate a
  two-segment URL, since a bare `owner/repo` panicked it on `parts[2]`.
  `internal/skills/skills_test.go` pins the payload contract against a recorded
  response.
- `web/` — React frontend; built into `internal/server/dist` for embedding.

## Key commands

- `make dev` — backend on :8080 (auth disabled) + Vite dev server.
- `make dev-backend` / `make dev-frontend` — split terminals.
- `make build` — `npm run build` (runs `tsc --noEmit`) then copies `web/dist`
  into `internal/server/dist` and `go build ./cmd/v1`. `make dev`/`build` skip
  `npm ci` when `node_modules/.package-lock.json` is newer than the package
  manifests, so an update does not trigger a multi-minute reinstall.
- `go build ./...`, `go test ./...` — backend compile + tests.

Always run `go build ./...` and `cd web && npm run build` (typecheck) after
backend and frontend changes respectively. After each round of changes, rebuild
and restart the local server with `V1_AUTH_DISABLED=true` (via `make dev-backend`
or `make dev`), then report: (1) the new stamped build version (`v1 <version>
(<commit>) listening on :8080`), and (2) confirmation that auth is disabled.

## Conventions

- Go: stdlib only for new dependencies unless unavoidable; `net/http` (Go 1.22+
  method-pattern routes), no framework. Errors returned upward, handled at the
  boundary. `writeJSON`/`writeError`/`decodeJSON` helpers live in
  `internal/server/server.go`. The one browser-automation dep is
  `github.com/chromedp/chromedp` (`internal/screenshot`) — it drives a shared
  headless Chrome for the `screenshot_app` agent tool; Chrome is auto-located,
  `V1_CHROME_PATH` overrides. The tool is only registered when the turn's
  model carries `imageInput` catalog metadata
  (`Server.modelSupportsImages`), which matches a catalog id exactly or by its
  namespaced form (`kimi-k3` ↔ `moonshotai/kimi-k3`) and falls back to any
  provider when the turn's provider is not a catalog entry (a user-added
  provider carries a generated id). A model the catalog does not know is
  treated as capable rather than text-only: a configured provider's picker list
  is its live `/models` output, which publishes no modalities, so an
  uncatalogued id would otherwise silently lose the tool while attachments —
  which never consult the flag — still reached the model. The
  `internal/llm` catalog cap (`maxModelsPerProvider`) is a guard against a
  runaway upstream, not a curation knob: a low cap truncated lists
  alphabetically and dropped real models together with their vision metadata.
  The shared headless Chrome is prewarmed in a background goroutine at server
  startup (`screenshot.Prewarm`), so the first `screenshot_app` does not pay
  the browser launch cost; a prewarm failure is retried on the first capture.
  The PNG reaches the model either as an
  injected user message with an image attachment (the built-in loop) or on the
  tool result (the pi-durable harness, whose OpenAI adapter turns tool-result
  images into a follow-up user message). Either way it is persisted as a user
  attachment and streamed to the UI as `injected_message`, which the chat UI
  folds directly onto the preceding `screenshot_app` tool card (inside the
  turn's `CollapsedToolsGroup`, rather than a separate `"From the agent"` row)
  so the screenshot is inspectable in the tool card live and after a reload.
  The model can embed the latest
  screenshot in its reply with `![screenshot](v1-screenshot)`, which the
  markdown renderer resolves to the most recent image attachment in the
  session (including screenshots folded into `screenshot_app` tool cards). The
  vision system-prompt note and the tool description make visual
  verification part of done: after a change that affects what the user sees,
  the agent is told to call `screenshot_app` and look at the image before
  reporting completion. The full-screen viewer's zoom controls are `fixed`, not
  `absolute`: inside a padded, notch-inset overlay an absolute child is laid out
  against the padding box and sat below the overlay's own close button.
  Node-mode previews are screenshotted via `preview.Manager.DirectURL`
  (the proxy requires a session when auth is on). A failed capture resets the
  shared Chrome (so a crashed/wedged browser never makes every later call
  return "context canceled") and retries once in a fresh browser. Preview
  startup cleans up orphaned Vite dev servers and stale command-lock files
  under the project's `node_modules/.vite/lock`, and stops with SIGTERM first,
  so `restart_preview` does not fail with "Found another Vite dev process".
- When a turn fails on a provider usage-wall error (5-hour, weekly, or monthly
  allowance limit, including URL-encoded `429` JSON payloads such as
  `GoUsageLimitError`), `ErrorMessageCard` unwraps the human-readable message
  and offers an **Auto-retry when usage resets** button (`parseUsageLimitError`
  in `web/src/chatUtils.ts`, persisted per error row in `localStorage` under
  `v1-usage-autoretry:<key>`) that counts down to the window reset (from the
  error text or the active provider's live usage window) and triggers
  `regenerate` automatically when the reset elapses.
- Attachments have no size limit. Images are scaled once when the turn is
  accepted (`agent.NormalizeImageAttachments`): both the stored copy and the
  model copy are bounded by a longest edge (2000px) and an encoded base64
  budget (~4.5 MB), re-encoding JPEG→JPEG / everything else→PNG and halving
  until it fits; undecodable formats and sources over 80 MP pass through
  untouched. The SPA scales images in the browser before upload, so the wire
  stays small. Text attachments are stored whole and truncated only in the
  model message (`agent.InlineTextAttachment`, 50 KB, with a note); the chat UI
  and the attachment endpoint still serve the full file. `POST /chat` caps the
  request body at 256 MB purely as a transport guard.
- Chat is organized into per-project sessions (`chat_sessions` table; messages
  carry a `session_id`, backfilled to the project's auto-created "Session 1").
  The chat/retry/queue/ask/compact/context endpoints all take a `sessionId`
  (falling back to the default session); runs are single-flight per
  (project, session) — `turnManager` in `internal/server/turns.go` keys on
  both, so sessions run independently.
- Chat runs are single-flight per session (`turnManager` in
  `internal/server/turns.go`): a second `POST /chat` while a run is active is
  queued onto the run's `turnQueue` atomically (`beginOrQueue`, 202 reply
  with the entry's id). Runs have no timeout (long generations run to
  completion; the stop endpoint cancels), but a sidecar that stops answering is
  not allowed to pin a session: on the harness path the wait for the runtime to
  accept the conversation is bounded (`harnessEnsureTimeout`, 90s) and a turn
  that goes quiet is watched, not guessed at — silence is not death. Past
  `harnessStallTimeout` (60s) the runtime is asked (`Bridge.Ping`) whether it is
  still there; one that answers is waiting on a provider (a reasoning model on a
  large context, or a provider that streams nothing before the round commits),
  and the turn keeps running up to `harnessStallCeiling` (10m of the sidecar
  saying nothing itself). Only an unresponsive runtime ends the turn with an
  error and a persisted partial; the wait is also skipped entirely while a host
  tool is executing (a build or install legitimately keeps the sidecar silent).
  INVARIANT: a turn v1 abandons it must also stop in the sidecar
  (`giveUp` aborts) — otherwise the model keeps running rounds whose every tool
  call reaches a turn that no longer exists and reads "no active turn for tool"
  (`internal/harness/bridge.go` logs that case, since from the model's side it
  looks like a tool that mysteriously fails). Without the guards, a session
  poisoned by a failed storage commit kept its run "active" forever: the chat
  sat on "Generation still running", the transcript never updated, and every
  later message queued behind a turn that would never do anything.
  `GET /chat/status` reports whether
  a run is active — the client polls it to attach to the run's live event
  hub (`GET /chat/watch`): a client returning to a running chat replays the
  events from now on through the normal stream handler, so the UI behaves
  exactly as if it had never left (streaming composer, live thinking and
  tool rows), and refreshes the transcript when the run finishes. A live stream
  can also be dead while the run is healthy (a buffering proxy, a suspended
  tab), so the same poll quiet-refetches the transcript while a run is active
  and this client is attached to nothing (throttled to one refetch per 4s):
  committed rounds then appear even though none of their events ever arrived.
  A transport that never delivers a first event (a proxy buffering the body, a
  tunnel that withholds it) is detected in `web/src/api.ts`
  (`STREAM_FIRST_EVENT_MS`, 15s) and raises `BufferedStreamError`: the chat then
  skips the watch attach for the rest of that turn and runs on the poll alone,
  instead of sitting on a live-looking stream that will never move. A healthy
  stream delivers its first event in well under a second, so this only fires on
  a transport that is actually buffering. A mid-response failure (token limit, network drop)
  persists the partial reply; retrying then continues from it and, on
  success, folds the partial + continuation into one message and drops the
  error (`ContinueFromID` in ChatParams, `MergeContinuedTurn` in the store). Queued messages can be reordered
  (`/chat/queue/reorder`), edited in place (`/chat/queue/edit`), or steered
  into the running turn (`/chat/queue/steer`). A message being edited is
  marked held (`/chat/queue/hold`): the follow-up drain skips it and the run
  waits for the edit to finish before sending it. The queue lives server-side (survives clients
  leaving) and processes in order as follow-up turns on the same SSE stream
  once the current turn finishes. A message can be steered explicitly via
  `POST /chat/queue/steer` — it is then injected into the running turn at the
  next round boundary (persisted and emitted as `injected_message`); unconsumed
  steers fall through to the follow-up queue. On the harness path the steer is a
  `turn.steer` call the sidecar routes through its own submit path, so the text
  travels in `content` (a `text` field is ignored and the steer bounces back to
  the queue); the Go side persists the injected message and emits its id, so the
  row survives a reload. INVARIANT: a mid-round injection (a steer, a
  screenshot, a compaction notice) lands after the text the round had already
  streamed: v1 writes that text as its own assistant row first
  (`flushRound` in `internal/server/harness_chat.go`, and the round's commit
  writes only the remainder, `unsavedText` — which, when the flushed fragment
  sits inside the committed text rather than prefixing it, keeps only what
  follows the fragment, or the commit re-writes what the flush rows already
  hold and the reader sees the answer twice after a reload). Store ids are the
  transcript's order, so a row persisted ahead of that text took an id before
  it and a reload put the user's message above the reply text that preceded it.
  The client mirrors the same boundary: `injected_message`/`notice` close the
  open assistant round (`assistantKeyRef`), or the model's next words are
  appended to the row above the user's message instead of below it.
  INVARIANT: a `run_end` does not end the turn while an injected message is
  still unanswered. A steer delivered mid-round runs as its own pi-durable
  generation AFTER the parent run ends, so `consumeHarnessTurn` tracks the
  request ids it injected (`pendingInjections`), clears them on the sidecar's
  `submission` records (`done`/`unanswered`), and keeps consuming until they
  are all answered (or `harnessSteerGrace` of silence passes). Ending at the
  first `run_end` orphaned the steered answer — it streamed to no consumer,
  never reached the transcript, and the store's last id then matched the
  reader's stale cache, so the missing answer survived every reload too.
  INVARIANT: a provider's first chunk can arrive inside the created text
  block (`text_start`/`thinking_start` carry the block's initial content), so
  the consume loop must take that content like a delta; dropping it left the
  streamed round starting mid-sentence and the flush rows holding a middle
  fragment of the answer.
 `GET /chat/queue` lists
  the queue and the pending steers (`steering` array, one entry per message
  steered but not yet injected — the UI shows them as pending rows with a
  spinner until the `injected_message` lands). The chat UI shows the queue as a pinned block above the
  composer. Sessions can be renamed (`POST /sessions/{id}/rename`) and forked
  (`POST /sessions/{id}/fork`, the `/fork [name]` chat command): the fork copies
  the transcript into a new session (name defaults to `<source> (fork)`) and the
  composer switches to it, leaving the original untouched. Copying also remaps
  the sessions' compaction snapshot's covered message id, which belongs to the
  source session. On the harness path the durable conversation is forked too
  (`conversation.fork` on the sidecar fork at the newest active entry, so
  compaction summaries come along) and the copy's id is stored on the new
  session; that failure is logged rather than failing the request, since the v1
  transcript is still a correct fork. A fork during a run is refused with
  `run_active` (409) — the sidecar would be copying a transcript it is still
  writing. Not implemented: per-message forks (rewinding to a mid-transcript
  point and branching there); the sidecar's `conversation.fork` already takes
  any entry id, so that is a UI choice.
  Edits and
  retries reject with `run_active` (409) while a run is active.
- Agent tools beyond file/command work: `set_project_name` renames the
  project (emits a `project_renamed` event so the UI header updates) — only
  the project's first session may rename it, later sessions are refused. A
  project's very first turn injects `newProjectNamingNote`
  (`internal/agent/agent.go`), telling the model to call `set_project_name`
  and `set_session_name` before any other work, so naming the thing the user
  asked for is a visible tool call instead of the project sitting on its
  opening prompt;
  `run_command_background` starts a command detached from the turn (shared
  `agent.BackgroundManager` on the server): the tool returns a job id, and the
  result is persisted as a user message ("[Background #id: …] finished…") when
  the command completes; the running turn's loop injects it at the next round
  (via `injected_message`), so the model can keep working and react when it
  arrives — and a job that finishes after the turn closed rides in ahead of
  the next turn's user message (`harnessPendingBackground` in
  `internal/server/harness_chat.go` prepends the persisted rows to the
  submission), so the durable conversation still learns how the command ended;
  Command tools start each shell in its own process group (`Setpgid`);
  `runCommand` and `BackgroundManager` call `killLingeringProcessGroup` after
  the shell exits so a backgrounded child (`something &`, e.g. a leaked
  Chromium) cannot outlive the tool call. The Docker image runs v1 under
  `tini` as PID 1 so orphaned Chromium/Node grandchildren are reaped instead of
  piling up as `<defunct>` processes.
  Data-repair migrations that scan the whole `messages` table
  (`markLegacyAgentRows`, `scrubStoredMessages`, `dropStaleFrameErrors`) are
  gated by `runOnceMigration` in `internal/store/store.go` with
  `migration_<name>_v1` rows in `settings`; without the marker a 400 MB
  transcript DB was rescanned on every startup and the sanitizer regex pass
  over already-clean messages held startup for minutes. `sanitize.Scrub` also
  has a conservative `needsScrub` fast path that skips `Text`/regexes for
  clean text (ANSI/control/CR, invalid UTF-8, known secret values and
  credential-format markers fall through to the full sanitizer). Bump the
  marker name when a repair's rules change.
  on a failed steer the row is persisted on the spot for that same delivery; `remember`/`forget` manage
  project-scoped memories (sqlite `memories` table, injected into the system
  prompt each turn, browsable in the Memories tab); `ask_user` blocks the
  turn on a questionnaire via the `askRegistry` (mirrors the permission
  pattern) and renders as an in-chat form — the question is also
  persisted per project in the sqlite `pending_asks` table and surfaced via
  `GET /api/projects/{id}/ask/pending`, so the card survives reloads and
  reconnects (a new turn, an answer, or a timeout clears it). The tool takes a
  single `question` (with `options`/`multi`) or a `questions` array of up to 4
  (`MaxAskQuestions`), each with up to 4 options (`MaxAskOptions`). An option is
  `{label, description?, preview?}` — a bare string is read as its label — and
  the UI renders the label with its description under it, plus the picked
  option's markdown `preview` in a pane beside the list. Every question also
  gets a free-text row (the UI appends it, so `askOptionSchema`/`isFreeTextLabel`
  drop a "type something" option a model sends) and the form has one note for
  the ask as a whole. All questions render stacked in one form; each answer is
  `{question, answer, options?, text?}` where `answer` is the picks and typed
  text joined and `options`/`text` are the structured parts, and the response
  carries `globalNote`. The response is parsed from the
  `{answers:[…], globalNote}` envelope (single-question asks included) or a
  bare `[{question,answer}]` array, or a plain string from an older client
  (`parseAskAnswers`), and the UI unwraps a stored answer that is itself a
  stringified array, so neither path shows JSON.
  Answers in progress are kept in `sessionStorage` under `v1-ask-drafts-v2`
  (`{picks: string[][], texts: string[], globalNote}`, keyed by the questions and
  their option labels, at most 8 entries) and cleared once the ask is answered
  or fails, so a remount cannot wipe them: the ask block lives in the
  transcript, and any transcript rebuild — a dropped live stream (the watch
  effect reloads it), the app returning from the background, a PWA relaunch —
  mounts a fresh block.
  The question text renders as markdown in every ask view (the answer stays
  plain text); `screenshot_app` is
  vision-gated (above); `fetch_url` fetches web pages for the model
  (HTML → text via `golang.org/x/net/html`). `vercel_deploy`/`vercel_status`
  (`agent.VercelTools`, wired by `Server.agentVercelTools`) are offered only
  when a Vercel account is connected and the project's deploy selector
  (`projects.vercel_mode`, resolved default "auto") is not "off": deploys go
  through the same path as the header button (`beginVercelDeploy`/
  `settleVercelDeploy` in `internal/server/handlers_vercel.go`) but wait for
  the deployment, target the linked Vercel project or create one named after
  this v1 project, and record the link on first success; `vercel_deploy` is
  plan-mode blocked. The selector (Project settings → Vercel: Auto/Always/
  Never) also drives the header button — auto shows it once the workspace has
  a `vercel.json` (the `hasVercelJson` field on the project JSON), always
  shows it regardless, never hides both button and tools.
- The agent credential store (`internal/credentials`, `handlers_credentials.go`) is a per-user global library stored in `user_settings` under `credentials`. `GET/PUT /api/credentials` manages the owner's entries (`id`, `name`, `value`, `env`, `autoEnabled`); `GET/PUT /api/projects/{id}/credentials` returns project metadata (never values), saves per-credential enable overrides (`projects.credential_toggles`; only toggles differing from the global `autoEnabled` are stored so later global changes still apply), and manages project-scoped credentials (`projects.project_credentials`, project-prefixed ids, optional `disabled` flag, values preserved when omitted on update). `credentials.Effective` resolves a project's credentials: global entries enabled by explicit toggle/auto default plus its own enabled project credentials, with a project credential overriding a global one with the same env var. Values are injected as environment variables into agent command/verify/background/container runs (`Executor.credentialEnv` in `internal/agent/env.go`, wired through `ChatParams.Credentials` / `PrepareExecutor`), and every known value is registered with `sanitize.AddSecret` so tool output and transcripts redact it before reaching a provider. The `credentials` tool is advertised only when the project has at least one enabled credential and returns names/env vars only, never values. Settings has a Credentials tab styled like the prompts/providers lists, and the project chat view has a Credentials tab beside Git for per-project toggles.
- Skills are loaded lazily: each turn's system prompt carries only a compact catalog of the project's enabled skills (`skills.CatalogPrompt`), and the agent loads full SKILL.md instructions plus supporting files on demand through the `use_skill` tool (`Executor.useSkill` in `internal/agent/tools.go`). `use_skill` is advertised only when the project has at least one enabled skill, and only enabled skills can be loaded by id. Per-project enable/disable overrides live in `projects.skill_toggles` (`GET/PUT /api/projects/{id}/skills`, only overrides differing from each skill's global `enabled` default are stored so later global changes still apply), mirroring credentials; the project chat view has a Skills & MCP tab beside Credentials, and the global Skills & MCP settings page holds both the installed skills list and the MCP servers list.
- MCP servers also have per-project enable/disable overrides (`projects.mcp_toggles`, `GET/PUT /api/projects/{id}/mcp`, only overrides differing from the global `enabled` default are stored). A project's effective servers are the globally enabled ones plus its override-enabled ones, minus its override-disabled ones; they drive the turn's tool schemas/tool set, the per-session manager, and `ChatParams.MCPAllowed` (the tool-execution guard). The chat view's Skills & MCP tab toggles both skills and MCP servers; the global lists live in Settings → Skills & MCP.
- System prompts are a per-user library, not one string: `GET/PUT /api/prompts`
  (`internal/server/handlers_prompts.go`, keys `system_prompts` and
  `active_prompt_id` in `user_settings`) holds named prompts and the account's
  default, and a project can name one of them (`projects.prompt_id`, Project
  settings → System prompt, `PATCH /api/projects/{id}` with `promptId`).
  `systemPromptForProject` resolves most-specific-first: the project's choice,
  then the account default, then the legacy single override (`keySystemPrompt`,
  kept as the "custom prompt fallback" in Settings → System prompts), then
  `V1_SYSTEM_PROMPT`. A project pointing at a deleted prompt falls back instead
  of failing the turn. Resolution happens once in `streamChatTurn`, so the
  harness path inherits it through `agent.BuildSystemPrompt`, and project custom
  `instructions` are appended to whichever prompt runs. The Settings → System
  prompts page is a list of prompt rows with per-row actions (set active,
  edit, delete) like the providers list: clicking a row opens the editor
  modal. The fallback/default prompt is the first row in the list (not a
  separate form) and is editable too, with a Reset-to-default button that
  clears the `keySystemPrompt` override back to the built-in base (or
  `V1_SYSTEM_PROMPT`); GET/PUT carry it as `fallback`/`default`.
- The bundled `delegate` extension runs a task in a separate sub-agent
  conversation (harness `delegate`) and appends `[v1-subagent:<conversationId>]`
  to its result. The delegate card is one clickable card — it never expands
  inline; clicking it (while running or after) opens
  `GET /api/projects/{id}/delegate/{conversationId}/messages` in a read-only
  dialog shaped like the main chat: the instructions sent to the sub-agent at
  the top as a tool-style block, then every user/assistant/tool/thinking block
  through the same `MessageRow`/`ToolBlocks` the transcript uses (the child
  conversation is never a v1 session). The sidecar keeps a finished child
  resolvable by id (`delegateConversations`, bounded) so the transcript loads
  after the delegate returns.
  The result carries a "No tools were used." note when the child made no tool
  calls, so an empty transcript is explicit rather than silent. While the
  delegate still runs, `Bridge.Attach` notifies the turn's `harnessToolRunner`,
  which emits a `delegate_started` event carrying the child id, so the card can
  open the transcript before the tool returns.
  Host tools called by a delegate resolve through the owning turn's run
  (`harnessToolRunner.findRun`), so a sub-agent can use file/command tools. A
  rewind fork repoints the conversation's tool-binding box at the fork
  (`toolBindings` in `sidecar/src/host.js`): the wrappers the fork inherited
  closed over the parent's id, whose `changes` entry a rewind deletes, so a
  delegate launched right after a retry failed with "no conversation to
  inherit a model from". A stopped turn stops its sub-agents: `turn.abort`
  aborts the delegate children of that conversation BEFORE the parent, because
  a child is an ownerless conversation the parent's abort does not reach and
  the delegate's tool call is a live task of the parent — aborting the parent
  alone cannot settle while that call still waits on the child, which hung a
  stopped turn on "Preparing session…" until Go's abort timed out (`abort
  failed: context deadline exceeded`) with the child still generating into a
  turn nobody read. `sidecar/test/delegate.test.mjs` drives a real delegate end
  to end against a scripted endpoint and pins the whole path: a child answers
  after a second ensure for a DIFFERENT model on the same upstream (the
  catalog-erasure regression — without the union in `registerProvider` that turn
  settles `unanswered` with reason `no_model` and no provider request at all),
  the child id reaches the host through `delegate.attach`, and a stop aborts a
  stalled child instead of waiting on it.
- The bundled `session-resume` extension (`internal/extensions/session-resume.js`,
  embedded by `internal/extensions/session_resume.go`) ships the
  `resume_command` tool and the `session-resume.command` pi-durable task. The
  tool writes a small job record and launches the command detached through a
  sidecar runner script (stdin `/dev/null`, process-group timeout kill), then
  returns a job id immediately. The background task polls the job until it
  exits and submits stdout/stderr/exit status back into the originating
  conversation with `whenBusy: "followUp"` and the deterministic request id
  `session-resume:<jobId>`, so a sidecar restart resumes the wait and a
  finished job never notifies twice. Job files live under
  `SESSION_RESUME_DIR` (default `~/.local/state/v1/session-resume/jobs`).
- Tool results are stored as JSON (the UI parses them) but re-encoded as
  TOON (spec: toon-format/spec) when fed to the model — encoder in
  `internal/agent/toon.go`, applied in `RunChat` history building. The model
  is told about the format in the system prompt. A result may also carry a
  `display` payload (`Executor.toolDisplay` — `ask_user` answers, `list_files`
  entries, `fetch_url`/`web_search` previews) that the chat renders instead of
  the raw JSON: the model always gets the raw result, and `display` is
  persisted in `tool_json` and streamed on `tool_end`.
- Chat tool cards render through `ChatPane.tsx`'s `ToolBlocks`/`ToolChip`: a
  result paired with its call becomes one card. Pure success acks
  (`{"ok":true}` with no payload — `isNoiseResult`) are dropped in BOTH the
  reload path and the live `tool_end` path, so an in-flight card matches the
  reloaded one (no JSON envelope glued under a nice preview). Generic tools
  show their raw JSON arguments collapsed behind an "Input" toggle when a
  result is present; `search_files`/`search_memories`/`set_todos`/`remember`/
  `make_plan`/`create_extension`/`create_skill`/`set_project_name`/`set_session_name`/
  `delegate` render purpose-built blocks instead (delegate shows the task as
  prose and its answer as a sub-agent card with a View transcript action). The `tool_start` event carries the call's full
  arguments JSON (not a path/command summary), so a live card — an edit diff
  with its +/- counts, a write's content, a todo/plan preview — renders the
  same as the reloaded one; the summary is only a fallback for empty args. A
  `done` event carrying `more:true` means the run continues — messages queued (or
  steered but unconsumed) while the turn ran become follow-up turns on the same
  stream — so the client skips the "turn finished" notification, its persisted
  notified marker and `finish()`, keeping the composer live; only the turn that
  empties the queue notifies. The server's push (`notifyTurnPush`) is gated on
  the same flag: an alert for a chat that keeps working sends the user to a
  session that is still running. The transcript refetch in `load()` is gated the
  same way (`runActiveRef`/`streamingRef`/watch/stream refs): a poll inside a
  running turn must not report its already-committed rounds as a finished turn. A
  `replace:true` on a `delta`/`reasoning`
  event means the text replaces the live value rather than appending — the
  harness sends it when a round's committed text is not an extension of what
  streamed (retry/abort), so a stale fragment isn't glued on. `write_file`
  content and `read_file` output are syntax-highlighted for the file's
  language (`highlightFile` in `web/src/markdown.ts`). Markdown previews in the
  Files tab render relative image paths (e.g. `./docs/shot.png` in a README)
  through `GET /api/projects/{id}/raw?path=…` (`handleRawFile` in
  `internal/server/handlers_projects.go`), which serves an extension-whitelisted
  image (`rawImageTypes`) with a sandboxing CSP — never HTML/JS, so the endpoint
  is not a same-origin script host.
- The chat composer is a markdown editor: Enter continues a list marker,
  double-space on a list line indents it one level, and Backspace on an empty
  indented item (depth 2+) un-indents it. Holding the composer's `+` button
  opens the same menu a tap does, with the debug-only items in it (the
  `Download debug logs` diagnostics dump, otherwise shown only with the Debug HUD
  on): reporting a chat that ended oddly must not require turning a debug
  setting on first. The release tap is swallowed, or the menu a hold just opened
  would close again.
- The transcript's work groups are per TURN: everything a turn produced between
  two user messages folds into ONE `CollapsedToolsGroup` — tools, reasoning,
  asks, background rows AND the turn's intermediate comments, in chronological
  order (`partWork` entries `{it, i, d}` in the render pass of
  `ChatPane.tsx`) — and only the turn's LAST text row (the summary) renders
  outside it. Splitting the collapse at every intermediate text (one group per
  work run) read as a column of small groups for one turn; the user asked for
  the whole turn in one collapse with the texts inside it, not beside it. An
  assistant text row transfers the buffer into the open part (`flushTurn`) but
  does NOT close it; `finishPartTurn` fires only at user/error rows and at the
  end of the loop, so a text-only change would regress to per-run groups. A
  LIVE `tool`/`ask` row is the open turn's work too (`workOf` maps it to the
  same `CollapseData` shape as the `toolCalls` a reload carries on the
  assistant message), so it joins the turn instead of closing it: pushing it to
  `rows` while the run streamed was what stuck as many round cards as the turn
  had rounds, next to the single group that appeared once the chat finished.
  The group is CLOSED by default and auto-opens only while the run is still
  adding to it (`active={live}` and a member whose call has no result, or an
  unanswered ask — a question is never hidden), then closes again when the run
  ends unless the reader toggled it (`touched`). When the group renders, the
  summary's own reasoning/calls fold into it as a member — but ONLY then: an
  uncollapsed turn (tool collapse off, or a turn with no work at all) renders
  the row verbatim, and a member built anyway duplicated its reasoning in an
  empty group. Mid-run the in-progress text is the current turn's summary, so
  the model's latest words stay visible below the group until a later round
  speaks. User and error rows never enter the pass's `turn` buffer — they close
  it and render standalone, so an error can never be swallowed by a collapsed
  group; a steered message (a user row mid-turn) splits the turn at itself, so
  work on either side collapses next to its own side of the transcript.
- A send during a run is QUEUED, not streamed: `POST /chat` answers 202 with the
  queue entry's id, and `streamBody` raises `QueuedError` (never reading that
  JSON as an empty event stream, which produced a synthetic `done`). `run()` then
  drops the optimistic row and attaches to the live run — the server persists the
  message when it drains the queue and announces it as `injected_message`, which
  is where it belongs in the transcript. Keeping the optimistic row pinned it to
  the bottom under text that kept streaming, and then showed it twice.
- A replayed watch frame never notifies: `replayLeftRef > 0` marks the prefix a
  watch connection replays, and a replayed `done`/`error`/`ask` is history (the
  turn ended before this client attached), so the in-page alert and the pushed
  notification are skipped for it. Notifying there is what stacked "finished"
  alerts on a chat that was still working, each naming an already-ended turn.
- The GitHub tab's repo is auto-detected: `GET /api/projects/{id}` fills
  `repoUrl` from the working tree's `origin` remote (`gitops.RemoteURL`) when
  the user hasn't linked one, so `showGitHubTab` can offer the tab on its own;
  linking or creating a repo in the Git tab refetches the project so the tab
  appears immediately. The repository is edited in Project settings (`PATCH
  /api/projects/{id}` with `repoUrl`, a bare `owner/name` normalizes to the
  GitHub URL), not in the GitHub tab — the tab has no repo input, just the
  repo name with Refresh and open-on-GitHub buttons. The pane's always-shown
  controls are that header; the Container images section is hidden when the
  repo publishes none (`GET /api/github/images` answers 200 with an empty
  list on a ghcr 404/NAME_UNKNOWN or 403/DENIED instead of a 502), Releases
  (`GET /api/github/releases`) lists published releases newest first, and each
  workflow run row puts a small icon "view run" link directly to the right of
  its status badge (the badge itself links to the run too). When a repo has
  both releases and ghcr images whose tag matches a release tag (normalized,
  leading `v` ignored), the separate Container images section is hidden and
  each matching release lists the `image:tag` as an artifact (GitHub exposes no
  native release→package link, so tag matching is the join; no match at all
  keeps the images section). Project settings
  save the text fields (name/instructions/repo)
  through a scoped Save button under them, while each toggle saves immediately.
  Memories are edited in a full-screen `Dialog` with a tags field.
- GitHub OAuth scopes are user-selectable: the Settings GitHub section's
  **Scopes** button opens a picker whose catalog is fetched at startup
  (`Server.LoadGitHubScopes`, `internal/server/github_scopes.go`) from GitHub's
  published docs markdown — not a hardcoded list — and cached in memory (a
  startup failure is logged and retried lazily by `GET /api/github/scopes`). The
  saved selection (`keyGitHubOAuthScopes`, default
  `repo workflow read:user read:packages`) is what both the device and redirect
  flows request.
- SQLite is accessed only through `internal/store`. Settings are key/value
  strings; env vars are fallbacks, sqlite overrides env. Prefix settings keys
  with a domain (`keyLLM...`, `keyGitHub...`).
- LLM providers come from the models.dev catalog (`internal/llm/providers.go`). `providers.json` pins a curated core (id/baseURL); the refresh (`RefreshCatalog`) then appends every other OpenAI-compatible provider from models.dev dynamically, so new providers appear without a code change. `knownBaseURLs` maps ids without a models.dev `api` field; runtime-added providers are persisted separately (not in the cache). `finalizeProviders` normalizes a saved provider's nil model list to `[]`: a `null` there (an endpoint whose `/models` never answered) crashes every client read of `provider.models`.
- A saved provider can be switched off without deleting it: `llmProviderRecord.Disabled` (`disabled` in the settings JSON, the eye toggle in Settings → LLM & providers, saved on its own) keeps the record and its key, but `finalizeProviders` skips the provider (so no picker offers it, and the SPA's provider lists filter it too), and `requireLLMKey` refuses a turn whose `providerId` names it with a 400 naming the provider — never a silent fallback to another endpoint. INVARIANT: the settings PUT replaces the saved list wholesale, so every save must send `disabled` back for each record (`providerPayload` in `web/src/pages/Settings.tsx`); omitting it would silently re-enable a switched-off provider when another one is edited, added or deleted.
- Plan usage is discovered from the base URL, never from the provider id: `internal/llm/usage.go` holds a `usageDrivers` registry keyed by host (OpenCode Zen/Go at `opencode.ai`, path `/usage`), so a provider that publishes allowance buckets needs only a driver entry, no handler, route or UI change. `GET /api/providers/usage?providerId=…` answers `{supported:false}` — not an error — when no driver matches, which is what greys out the composer's rings button instead of hiding it; the client caches for 60s and the server for 60s (10 min for `supported:false`). Windows come back in display order (rolling/5 hour, weekly, monthly) and the rings are drawn outermost-first, so the shortest window reads first.
- The composer's square buttons (context, plan usage, permissions, minimap, thinking, tools, tasks) are user-configurable and **account-scoped like the tab bar**: `ComposerButtonLayout` in `web/src/utils.ts` rides in the Appearance settings (`composerButtons: {order, hidden}` in `internal/server/appearance.go`), mirrored to `v1.composerButtons` localStorage for the synchronous read; **at most `MAX_COMPOSER_BUTTONS` (4) are visible** (an older or hand-edited layout has its overflow demoted into `hidden`), the model-name button is `flex-1` so it expands into whatever the buttons leave, and ChatPane re-reads the layout through `subscribeAppearance`. Settings → Appearance → Composer buttons edits it.
- Frontend: React function components + hooks, Tailwind, no CSS-in-JS. Shared
  UI primitives live in `web/src/components/ui.tsx`; types in `web/src/types.ts`;
  API client in `web/src/api.ts`.
- Frontend/backend JSON fields are camelCase. Backend keys use the `key*`
  constants in `internal/server/server.go`.
- Every settings form that saves through `SaveRow` (ui.tsx) must pass `pulse`
  — a boolean set while the form differs from what's persisted — so the Save
  button glows (`v1-save-breathe`) until the user saves. Match existing call
  sites (Settings.tsx, ToolSettings.tsx, ProjectPane.tsx); don't ship a new
  form with `pulse` omitted or hardcoded.
- `Dialog` (ui.tsx) locks body scroll while open (`overflow: hidden`); dialog
  bodies that scroll use `overscroll-contain` so wheel/touch momentum doesn't
  chain to the page behind the overlay. `fixedBody` splits a fixed header from
  a scrolling body — use it for tall dialogs (tools, model picker).
  `fullScreen` dialogs are full-bleed on mobile and size to
  `max(var(--v1-app-height,0px),100dvh)` like the project shell.
- Appearance settings are account-scoped, not device-scoped: theme, chat side,
  the project tab bar, pretty-printed tool JSON, tool-call collapse and
  thinking collapse are one JSON object per user (`keyAppearance` in
  `internal/server/appearance.go`, `user_settings` row, GET/PUT `/api/settings`
  field `appearance`, patched knob by knob so one control saving never pushes the
  others back). The SPA keeps a localStorage MIRROR of it (`web/src/appearance.ts`):
  reads stay synchronous (the theme must paint before the fetch, the chat side and
  tab bar are read during render, the chat asks how to render on every row), a
  change writes the mirror and the account, and `hydrateAppearance()` (called from
  `main.tsx`) applies the owner's values after mount — `Project.tsx` and
  `ChatPanel.tsx` subscribe (`subscribeAppearance`) because they read those two
  once at mount. INVARIANT: the account is the source of truth, so a new
  appearance knob belongs in `appearanceSettings` with its default in
  `defaultAppearance()` (a resolved GET value, never a zero value) and in the
  mirror, not in a second localStorage-only flag.
- `ToolSettings` (chat tools dialog + Settings → Tools & permissions) shows one
  section at a time under a fixed `shrink-0` tab bar with a separate scroll
  container below. The tab bar is NOT `sticky` — it sits in a non-scrolling
  flex column so it never moves. On the Settings page the tools pane gets a
  fixed-height flex column (`overflow-hidden` main, no page padding) so the
  same pinning works there; other Settings pages scroll `main` as before. The
  tools list is the exception: on a phone the three cards plus the list are
  taller than the pane, so the whole column keeps its natural height and the
  tab's outer scroller moves it (the list's edge fade is neutralized below `md`
  by `.v1-fade-y-md`); from `md` up the list gets its own scroll container under
  the cards.
  `initialPermissionMode` is passed from the chat header so the permission cards
  don't flash the default (`ask`) before the server value loads.
- Token usage shows per turn: the backend stores usage per assistant message,
  and each turn-final assistant message renders its round's counts beneath it
  (from persisted usage on reload and from the live `done` event). There is no
  cumulative session total. A per-round `context` SSE event moves the context
  ring live while a turn runs; `done` still triggers an authoritative refetch.
- iOS PWA: the project view root uses `v1-safe-top` so content clears the
  Dynamic Island; the mobile bottom nav uses
  `pb-[calc(env(safe-area-inset-bottom)/2)]` — half the home-indicator inset,
  so the labels just clear the indicator while the bar sits as low as
  possible. `useAppHeight` pins
  `--v1-app-height` to work around stale viewport bounds in standalone mode;
  the root is `h-[max(var(--v1-app-height,0px),100dvh)]` — at cold launch iOS
  JS viewport metrics read too small while `100dvh` is nearly correct, so the
  taller of the two wins. In standalone mode the largest measured height is
  kept (never shrunk), capped at the screen size (zoomed-out/expanded states
  report huge visual viewports — a bogus 1241 once got persisted, so the keys
  are v2), and persisted per orientation in `localStorage`
  (`v1-app-height-v2:<portrait|landscape>`); the inline script in
  `web/index.html` restores it before first paint so cold launches start at
  the last known-good height. Full-screen standalone (window width matches
  the screen) additionally floors the height at the screen size, so a fresh
  install with no stored value can't float the bottom nav above a gap while
  iOS reports the viewport too short at cold launch. INVARIANT: in standalone
  the shell must never be shorter than the visible viewport — preserve the
  screen-size floor and the touch/foreground re-measure (iOS only recalibrates
  stale metrics on interaction) in both files. Keep the inline script and the
  hook in sync.
  The viewport meta locks zoom (`maximum-scale=1, user-scalable=no`) so pinch
  zoom can't distort the metrics again, and the inline script resets
  `scrollRestoration`/`scrollTo(0,0)` — iOS restores PWA scroll offsets
  across launches. The preview iframe sits absolutely positioned inside an
  `overflow-hidden` stage (PreviewPane) because iOS expands in-flow iframes
  to their content height, which stretches the whole page.
- No comments unless they add real value; match surrounding style.

## Boundaries

- Always: run the checks in "Key commands" after changes; keep edits scoped;
  update this file and the README when you change what they document; after a
  successful turn, commit the work and push `main` automatically — the user has
  pre-authorized automatic commit+push after every successful turn, so do not
  ask. Only push once the checks pass; if they fail, fix first and report.
- Ask first: git reset/rebase or any history rewrite, deleting files or data
  outside the task's scope, installing dependencies, touching `data/` (the dev
  database), changing auth or permissions logic. (Commit+push after a
  successful turn is already pre-authorized — see "Always" above.)
- Never: commit secrets or `data/`, weaken path-escape/SSRF guards in the
  agent tools, or add non-stdlib Go dependencies without a stated reason.

Contributor workflow (PR flow, CI gates, releases) is in
[CONTRIBUTING.md](CONTRIBUTING.md).

<!-- OPENWIKI:START -->

## OpenWiki

This repository has a generated `openwiki/` evidence index. It is optional just-in-time context, not required startup reading.

- Do not enumerate, preload, or search wikis at task start. Use retrieval when the user asks for it, when unfamiliar architecture or dependency behavior materially affects the task, or when source inspection leaves an important uncertainty. Stop once the question is grounded.
- When those conditions apply and OpenWiki retrieval tools are available, use `openwiki_search` for just-in-time context and `openwiki_read` for the relevant complete sections. If search returns `workspace_required`, ask which listed workspace to use and retry with its ID.
- Use `openwiki_list_workspaces` or `openwiki_list_wikis` when workspace membership itself needs to be discovered.
- If the retrieval tools are unavailable, read `openwiki/quickstart.md` and follow its links to the relevant pages.
- Treat source code and tests as authoritative. A brief's unknowns and review items are verification gaps, not automatic requirements.
- Prefer the narrowest quiet validation that proves the changed behavior. Preserve complete failure output.

Use the repository's documented maintenance process to refresh generated pages after source changes. Check its configuration and completed runs before relying on automatic updates. Do not hand-edit generated OpenWiki pages unless explicitly asked; prefer updating source code/docs and letting OpenWiki regenerate.

<!-- OPENWIKI:END -->
