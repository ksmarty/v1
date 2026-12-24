# v1

A self-hosted [v0](https://v0.dev) clone: chat with an AI and it builds real web apps for you — with live preview, a file browser, a built-in terminal, and GitHub integration. Everything ships as **one self-contained Docker container**.

## What it does

- **Chat → app** — describe what you want; the AI scaffolds and iterates on a real web app.
- **Live preview** — every generated app runs its own dev server, streamed straight into the browser.
- **File browser** — inspect and edit the generated source.
- **Diagrams in chat** — a model-written `mermaid` fence renders inline; tap it to open it full size and export SVG or a 3× PNG.
- **Terminal** — a real shell inside the container, from the browser.
- **GitHub integration** — import existing repos, or create and push new ones.
- **Your models** — provider selector for any OpenAI-compatible endpoint (models.dev catalog, same data opencode/pi use).
- **Agent credentials** — keep secrets in a per-user credential store; enable them per project (or auto-enable globally), or add credentials that belong only to one project, and the agent's commands receive them as environment variables without their values ever being sent to the model provider.
- **Your look** — 17 [Happy Hues](https://www.happyhues.co) themes plus a chat-left/chat-right layout toggle (Settings → Appearance; per-device).

## Quickstart

> The image bundles **rootless podman** so v1 can build and run containers
> for you (the `run_container` skill). Nested containers need the outer
> container to run `--privileged` (or equivalent capabilities) — see
> [Docker container privileges](#docker-container-privileges).

```bash
docker run -d \
  --name v1 \
  -p 8080:8080 \
  -v v1-data:/data \
  --privileged \
  -e OPENAI_API_KEY=sk-... \
  ghcr.io/<owner>/v1:latest
```

Open http://localhost:8080 — on first run you get a setup screen to create your login.

Replace `<owner>` with the GitHub user/org that publishes the image (e.g. your fork).

### docker compose

A [`docker-compose.yml`](docker-compose.yml) is included for convenience — the `privileged: true` flag required for nested containers is already set:

```bash
# first edit the file: replace <owner> in the image name (or use `build: .`)
docker compose up -d
```

### Build from source

```bash
docker build -t v1:local .
docker run -d -p 8080:8080 -v v1-data:/data --privileged v1:local
```

## Docker container privileges

The v1 image bundles **rootless podman** so the agent's `run_container` skill can build and run containers for you. Running containers inside the v1 container (docker-in-docker) requires the *outer* container to allow nested containers — without it, `run_container` fails with `no container runtime found` (podman sees no user namespace).

**Simplest: run the container privileged**

```bash
docker run -d --privileged -p 8080:8080 -v v1-data:/data ghcr.io/<owner>/v1:latest
```

**Least privilege alternative** — drop `--privileged` and grant exactly what nested podman needs:

```bash
docker run -d \
  -p 8080:8080 \
  -v v1-data:/data \
  --cap-add SYS_ADMIN \
  --security-opt seccomp=unconfined \
  -e OPENAI_API_KEY=sk-... \
  ghcr.io/<owner>/v1:latest
```

Requirements in both modes:

- **Host kernel must allow user namespaces**: `kernel.unprivileged_userns_clone=1` (on Ubuntu 23.10+ also set `kernel.apparmor_restrict_unprivileged_userns=0`).
- `--privileged` (or the seccomp override above) provides `/dev/fuse`, which the rootless storage driver (fuse-overlayfs) mounts; without it podman falls back to the slower `vfs` storage driver instead of failing.
- The `node` user inside the image has a subordinate id range (`/etc/subuid`/`/etc/subgid`, `100000:65536`) so rootless podman can map container uids.
- On Docker Desktop / Podman Desktop / colima (macOS/Windows), nested containers work out of the box with the privileged setting on recent versions — you may also need to enable the "Rosetta"/VM memory settings for large image builds.

`docker compose up -d` from the checked-in [docker-compose.yml](docker-compose.yml) already applies `privileged: true`, so no extra flags are needed there.

## Configuration

All configuration is via environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `V1_PORT` | `8080` | Port the HTTP server listens on. |
| `V1_DATA_DIR` | `/data` | Data directory (projects, previews, database). Mount a volume here. |
| `V1_AUTH_DISABLED` | `false` | `true` disables auth entirely — localhost/trusted networks only. |
| `V1_PASSWORD` | — | Static login password (skips the first-run setup screen). |
| `OPENAI_API_KEY` | — | API key for the model provider. |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | Any OpenAI-compatible endpoint. |
| `V1_MODEL` | `gpt-4o` | Model used to generate apps. |
| `V1_GITHUB_TOKEN` | — | GitHub personal access token (repo import/push). |
| `V1_GITHUB_OAUTH_CLIENT_ID` | — | Client ID of a GitHub OAuth App (for the OAuth connect flows below). |
| `V1_GITHUB_OAUTH_CLIENT_SECRET` | — | Client secret of the GitHub OAuth App; enables the redirect (authorization-code) connect flow with no code entry. Fields set via env are read-only in Settings. |
| `V1_AUTH_OIDC_ENABLED` | — | `true` forces OIDC login on (also auto-enables when all `V1_OIDC_*` are set). |
| `V1_OIDC_ISSUER` | — | OIDC issuer URL. For Authentik: `https://auth.example.com/application/o/<slug>/`. |
| `V1_OIDC_CLIENT_ID` | — | OIDC client ID registered with the provider. |
| `V1_OIDC_CLIENT_SECRET` | — | OIDC client secret. |
| `V1_OIDC_REDIRECT_URI` | — | Callback URI, e.g. `https://v1.example.com/api/auth/oidc/callback`. Auto-derived if unset. |
| `V1_OIDC_ALLOWED_EMAILS` | — | Comma list of emails allowed to log in (empty = any authenticated user). |
| `V1_OIDC_ADMIN_EMAILS` | — | Comma list of emails granted the admin role on OIDC sign-in (case-insensitive; applied on first login and promotions). |
| `V1_MAX_PREVIEWS` | `3` | Max preview dev servers running at once. |
| `V1_ALLOW_SIGNUP` | `false` | `true` lets anyone register a (non-admin) account from the login page. |
| `V1_VERCEL_TOKEN` | — | Vercel personal access token (see Vercel integration below). |
| `V1_VERCEL_CLIENT_ID` / `V1_VERCEL_CLIENT_SECRET` | — | Vercel OAuth app credentials. |
| `V1_VERCEL_REDIRECT_URI` | auto-derived | Pins the Vercel OAuth callback URI. |
| `V1_MCP_REDIRECT_URI` | auto-derived | Pins the remote MCP OAuth callback URI. Defaults to `<origin>/api/auth/mcp/oauth/callback` (under `/api/auth/`, which the auth middleware leaves public because the authorization server redirects the browser there without a v1 session). |
| `V1_CONTEXT_BUDGET` | `12000` | Token budget the context indicator and auto-compaction are computed against. |
| `V1_CONTEXT_THRESHOLD` | `0.80` | Fraction of the context budget that triggers auto-compaction. |
| `V1_SYSTEM_PROMPT` | built-in | Extra global system-prompt text appended to the built-in agent system prompt. |
| `V1_CHROME_PATH` | auto-detect | Chrome/Chromium binary for the `screenshot_app` tool. |
| `V1_HARNESS` | `pi` | Chat harness: `pi` (the pi-durable sidecar, default) or `go` (the built-in agent loop). See [Chat harness](#chat-harness). |
| `V1_SIDECAR_CMD` | `node` | Runtime executable for the pi-durable sidecar. |
| `V1_SIDECAR_SCRIPT` | next to the binary | Sidecar entrypoint; defaults to `<dir of v1>/sidecar/{dist,src}/host.js`, then the repo's `sidecar/src/host.js`. |
| `V1_SIDECAR_SOCKET` | `$V1_DATA_DIR/harness.sock` | Unix socket the sidecar listens on. |
| `V1_HARNESS_DB` | `$V1_DATA_DIR/harness.sqlite` | pi-durable store for harness transcripts. |
| `V1_SIDECAR_MAX_RESTARTS` | `3` | Consecutive crashes tolerated before the server gives up on the sidecar. |
| `V1_HARNESS_DEBUG` | off | Log every agent event the sidecar forwards (diagnosing the SSE translation). |

### Chat harness

Chat turns are driven by a **pi-durable sidecar** — a small Node process that
owns the model call, the turn loop and the durable transcript, and calls back
into Go for every tool and approval. `V1_HARNESS=go` hands them back to v1's
built-in Go agent loop instead.

- The sidecar starts in the background alongside the HTTP server (so the UI and
  `/api/healthz` are available immediately) and is supervised: a crash is
  restarted with backoff, and a crash loop stops the server from pretending chat
  works. A chat turn waits for sidecar startup before running.
- Tools, file access, previews, approvals and auth stay in Go. The sidecar
  never touches the workspace directly.
- Transcripts live in `V1_HARNESS_DB` (separate from v1's own SQLite store),
  so a chat session's conversation is remembered across restarts. A forked chat
  session (the `/fork` chat command) carries its own copy of the conversation,
  so the two branches evolve independently.
- The sidecar is plain ESM run by `node` (see `sidecar/`), so there is no
  build step; `npm install` in `sidecar/` is enough. Running v1 from a checkout
  needs that once — `make sidecar-deps`. Make targets skip `npm ci` when
  `node_modules` already matches the lockfile, so restarts after an update are immediate.
- A sidecar that cannot start is reported, not a silent fall back to the Go
  loop: `/api/healthz` reports `harness: "error"` with the error, and chat turns
  fail with the fix hint. `make sidecar-deps`, or `V1_HARNESS=go` to opt out per
  process.

### LLM providers

The Settings page has a **provider selector** powered by a [models.dev](https://models.dev) catalog (the same provider data opencode/pi use): pick a provider (OpenAI, OpenRouter, opencode zen, Google, Groq, DeepSeek, Mistral, xAI, Moonshot, Zhipu, Together, Fireworks, Cerebras, Ollama, LM Studio, …), and the base URL and model list fill in automatically — just paste your key and pick a model. Not in the list? Use **Browse all models.dev providers…** to search the full catalog, or **Custom endpoint** for anything else OpenAI-compatible. A refresh button pulls the latest model lists from models.dev.

Env vars work too (and act as fallbacks for UI settings). Examples for `OPENAI_BASE_URL`:

- **OpenAI**: `https://api.openai.com/v1`
- **OpenRouter**: `https://openrouter.ai/api/v1`
- **Ollama** (running on the Docker host): `http://host.docker.internal:11434/v1`

If you already use a provider through its OpenAI-compatible endpoint (the way opencode users point at OpenRouter, Together, etc.), point v1 at the same endpoint with the same key and set `V1_MODEL` accordingly.

### Memory embeddings

Memory retrieval works with no configuration — it falls back to lexical
matching. Point it at an embedding provider in **Settings → Tools & permissions
→ Memory embeddings** and it matches by meaning instead, so a memory written one
way is found by a question asked another. Three providers:

- **Built-in** — a BERT-family encoder run inside v1, so nothing leaves the
  machine and no key is needed. Any sentence-transformers model of the BERT
  family works: BERT, DistilBERT, MiniLM and NomicBERT derivatives
  (`all-MiniLM-L6-v2` by default, plus `bge-small-en-v1.5`, `gte-small`,
  `nomic-embed-text-v1.5`, …). Paste a Hugging Face model page URL or an
  `org/name` id. RoBERTa, MPNet, DeBERTa and ModernBERT are refused rather than
  run incorrectly. Weights (~90 MB for the default) download on first use into
  `V1_MODEL_CACHE` (default `~/.cache/v1/models`) and are reused after that,
  including offline.
- **OpenAI-compatible** — any `/embeddings` endpoint: Ollama, LM Studio,
  llama.cpp, OpenAI.
- **Hugging Face** — the hosted inference API.

**Download & test** in the settings page fetches a built-in model up front and
reports its vector width, so one that cannot run fails there rather than
quietly degrading retrieval later. Memories without a vector are embedded in
the background over the next few turns, and switching models re-embeds them.

## Auth

v1 is multi-user: each person gets their own account, settings and projects.

1. **First-run setup** (default) — the first browser to hit a fresh instance
   creates the **admin** account (username + password).
2. **`V1_PASSWORD`** — sets up the admin account (`admin` / this password)
   automatically on first start.
3. **`V1_AUTH_DISABLED=true`** — no auth at all. Only for localhost or
   networks you fully trust.

### Accounts

- The first account is the admin. Admins manage accounts from
  **Settings → Users**: create users (optionally admins) and delete accounts
  (deleting a user removes their projects).
- **Open registration** — set `V1_ALLOW_SIGNUP=true` to let anyone create an
  account from the login page (non-admin).
- **Isolation** — every user sees only their own projects, even admins.
  Projects, chat history, memories and todos are per-owner; previews,
  terminals and agent runs are scoped to the project.
- **Settings are per-user** — LLM providers and keys, GitHub/Vercel tokens,
  agent credentials, thinking defaults and permission modes are
  personal. Anything a user hasn't set falls back to the shared/global value
  (or the environment). Instance-level configuration (OAuth app credentials,
  MCP servers, skills) is shared, with per-project skill and MCP
  enable/disable overrides. The base system prompt is built into the app
  and shown read-only in Settings.
- **OIDC sign-in** auto-provisions an account on first login (keyed by the
  verified email).

### Authentik / OIDC login

Sign in through your [Authentik](https://goauthentik.io) instance (or any
other OIDC provider) as an alternative to — or instead of — the password:

1. In Authentik, create an OAuth2/OpenID Connect **Provider**, then an
   **Application** bound to it. For the provider, set the **Redirect URI** —
   the **callback URI** v1 shows you (see below); by default it is
   `https://your-v1-host/api/auth/oidc/callback` (the exact origin v1 is
   served at, plus that path).
2. Configure v1 with the minimal fields — **Issuer**, **Client ID** and
   **Client secret** — either in Settings → Auth → **OIDC login** (admin
   only, applied without a restart) or via the env vars:
   - `V1_OIDC_ISSUER` — the provider's **Issuer URL** (found on the Authentik
     provider page; shaped `https://auth.example.com/application/o/<slug>/`).
   - `V1_OIDC_CLIENT_ID` and `V1_OIDC_CLIENT_SECRET` — from the provider page.
   - `V1_OIDC_REDIRECT_URI` — optional; defaults to
     `https://<host>/api/auth/oidc/callback`, derived from
     `X-Forwarded-Proto`/`Host` (fine behind a proxy that forwards those
     headers). The Settings page shows the effective URI.
   - `V1_OIDC_ALLOWED_EMAILS` — optional comma list to restrict sign-in
     (blank = any authenticated user).
   - `V1_OIDC_ADMIN_EMAILS` — optional comma list of emails granted the
     **admin** role (case-insensitive). Applied when an account is first
     auto-provisioned, and on later sign-ins it promotes an existing matching
     user. Omit to make every OIDC user a regular (non-admin) account.
3. Restart (env vars only). The login screen shows **Sign in with Authentik**
   alongside the password field. The sign-out button still ends the local
   session.

Settings saved in the UI override the env vars; the OIDC client is rebuilt
immediately on save. An empty callback URI in the settings keeps the
per-request default.

OIDC auto-enables when `V1_AUTH_OIDC_ENABLED=true`, or when all of issuer /
client ID / client secret / redirect URI are set. When OIDC is configured the
first-run password setup is skipped, so it can be the only authentication
method. The flow uses Authorization Code + PKCE and validates the ID token
signature, issuer, audience and nonce.

> Keep the Issuer URL verbatim, including the trailing slash — Authentik
> publishes it with one (e.g. `https://auth.example.com/application/o/v1/`)
> and v1 passes it through to the provider's discovery document unchanged.

Users who sign in via OIDC have no password to change, so the **Auth**
(change password) settings are hidden from them. Admins who use OIDC keep the
Auth page so they can still reach the OIDC configuration, but the password
form is replaced with a note pointing at the identity provider.

## Reverse proxy

v1 uses WebSockets (terminal, preview dev-server HMR) and SSE (chat streaming), so the proxy must pass both.

### nginx

```nginx
server {
    listen 80;
    server_name v1.example.com;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;

        # WebSockets (terminal, preview dev-server HMR)
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";

        # SSE (chat streaming) — do not buffer
        proxy_buffering off;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Long-lived streams
        proxy_read_timeout 1h;
    }
}
```

### Caddy

```caddy
v1.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

Caddy handles WebSocket upgrades and SSE flushing automatically — no extra config needed.

### Traefik (v2 / v3)

Traefik passes WebSocket upgrades and SSE responses through by default — no buffering middleware is required. It also sets `X-Forwarded-Proto` automatically, which v1 needs to decide between Secure/plain cookies and to derive the OIDC redirect URI.

Example with labels on the v1 container (docker-compose):

```yaml
services:
  v1:
    image: ghcr.io/<you>/v1:latest
    volumes:
      - v1-data:/data
    labels:
      - "traefik.enable=true"
      - "traefik.http.routers.v1.rule=Host(`v1.example.com`)"
      - "traefik.http.routers.v1.entrypoints=websecure"
      - "traefik.http.routers.v1.tls.certresolver=letsencrypt"
      - "traefik.http.services.v1.loadbalancer.server.port=8080"
```

Notes:

- The port must match `V1_PORT` (default `8080`).
- No `traefik.http.middlewares.*` entries are needed for SSE or WebSockets — Traefik neither buffers SSE nor blocks upgrade requests.
- For the Docker provider to see the labels, mount the Docker socket into Traefik with `providers.docker=true` and, if the container is on a separate network, add `traefik.docker.network=<network>`.
- v1's container healthcheck calls `wget` on `/api/healthz`; you can mirror it with `traefik.http.services.v1.loadbalancer.healthcheck.path=/api/healthz` if you want Traefik to also health-check the backend.
- If you use Authentik's forward-auth (Traefik middleware) in front of v1, note that v1 has its own login — either let v1 handle auth (skip forward-auth) or gate `/` with forward-auth and leave `/api` to v1. Do not stack both, or you'll get a double login.

### If streaming stops working (a buffering proxy)

The symptom is specific: the agent starts running, no tool calls or thinking
appear, the composer keeps saying "Generation still running", and the answer
shows up only once the turn is over. The run itself is healthy — the proxy is
holding the response body. SSE (`text/event-stream`) must not be buffered or
compressed; the nginx line is `proxy_buffering off;` (see above), and on
Cloudflare-hosted tunnels a Cache Rule that bypasses `/api/*` (plus Rocket
Loader off) is usually what fixes it.

v1 degrades rather than freezing: when a stream delivers no event within 15
seconds it is treated as buffered, and the chat falls back to polling
`GET /api/projects/{id}/chat/status` and refetching the transcript, so the
rounds that have committed appear as they land and the turn completes normally
in the background. You lose token-by-token output, not the turn.

## GitHub integration

Two ways to connect GitHub — either one enables **importing existing repos** and **creating + pushing new repos** for generated apps.

### OAuth (recommended)

Connect with GitHub by OAuth. Two flows, chosen automatically based on whether
a **client secret** is configured:

- **Redirect flow (no code entry)** — used when a client secret is saved (or
  set via `V1_GITHUB_OAUTH_CLIENT_SECRET`). Clicking **Connect with GitHub**
  bounces to GitHub and straight back to the app.
- **Device flow (code entry)** — used when only the Client ID is set. You
  enter a code shown in the app at github.com/login/device. Works behind any
  reverse proxy without a callback URL.

Setup:

1. Create an OAuth App at <https://github.com/settings/developers> → **New
   OAuth App**.
2. **Callback URL**: `<your-origin>/api/auth/github/oauth/callback` (needed
   for the redirect flow; the exact origin v1 is served at, plus that path).
   Enable **Device Flow** in the app's settings too, so the fallback works.
3. Paste the app's **Client ID** (and **Client Secret** for the redirect
   flow) into Settings → GitHub, or set `V1_GITHUB_OAUTH_CLIENT_ID` /
   `V1_GITHUB_OAUTH_CLIENT_SECRET`. When either is set via env, the field is
   read-only in Settings.
4. Click **Connect with GitHub**. v1 requests the `repo workflow read:user
   read:packages` scopes (`read:packages` is needed to list your ghcr.io
   container images in the GitHub tab; `workflow` lets the agent commit
   GitHub Actions files under `.github/workflows/`).

### Personal access token

Paste a PAT into Settings → GitHub (or set `V1_GITHUB_TOKEN`). Required scopes:

- **Classic PAT** — the **`repo`** scope (full repository access). This covers clone, push, and creating repos.
- **Fine-grained PAT** — Repository access: your repos; Permissions: **Contents: Read & write** (Metadata: Read is automatic). Note: fine-grained tokens **cannot create new repositories** via the API, so the "create repo & push" flow needs a classic PAT or OAuth.

## Vercel integration

Deploy any v1 project to Vercel from the project page — the ⚡ button next to GitHub in the header. Each project has a **deploy selector** in project settings (Auto / Always / Never, default **Auto**): *Auto* shows the ⚡ button once the workspace has a `vercel.json`, *Always* shows it for every project, and *Never* opts the project out entirely — header button and agent tools both. Two ways to connect an account:

### OAuth (recommended)

1. Create an OAuth2 app at <https://vercel.com/account/settings/oauth>. Add the callback URL
   `<your-origin>/api/auth/vercel/oauth/callback` (see the exact value on the Settings → Vercel page; it's derived from the request host and honors `X-Forwarded-Proto`, so it works behind a reverse proxy — set `V1_VERCEL_REDIRECT_URI` if you'd rather pin it).
2. Paste the **Client ID** and **Client Secret** into Settings → Vercel in v1 (or set `V1_VERCEL_CLIENT_ID` / `V1_VERCEL_CLIENT_SECRET`) and save.
3. Click **Connect with Vercel** and authorize. Access tokens expire after an hour; v1 refreshes them automatically with the refresh token.

### Personal access token

Paste a token from <https://vercel.com/account/tokens> into Settings → Vercel (or set `V1_VERCEL_TOKEN`). A manual token needs the **`deployment`** and **`user`** scopes.

Deploys are made from the project's current files on disk (`.git`, `node_modules`, `.vercel`, `.next`, `.cache` are excluded) — the framework is auto-detected by Vercel, exactly like v0. Direct uploads are capped at ~35 MB of files; larger projects should be pushed to GitHub and deployed from there.

The agent has the same power: with an account connected and the selector not set to Never, every turn offers the `vercel_deploy` and `vercel_status` tools, scoped to the current project. `vercel_deploy` waits for the deployment and reports the URL (default target `preview`; `production` only when asked), and it creates a Vercel project named after this one when none is linked yet — so "deploy this" works even before a `vercel.json` exists.

## Local development

Requires Go 1.26+ and Node 22+.

```bash
make dev      # backend (:8080, auth disabled, ./data) + frontend dev server
              # …or two terminals: `make dev-backend` and `make dev-frontend`
make build    # production build → bin/v1 (frontend built and embedded)
make docker   # local docker build (tags v1:local)
```

## Contributing

Bug reports and PRs welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) for setup,
local checks, and the conventional-commit flow that drives releases. Agent
instructions are in [AGENTS.md](AGENTS.md).

## Security

v1 is a dev tool that executes AI-generated code — **the Docker container is
the isolation boundary**. Treat it as such:

- The agent's shell, terminal, and preview dev servers run with your user's
  privileges. Outside Docker there is no sandbox: a project can read anything
  your user can read.
- `npm install` / `pnpm install` run package lifecycle scripts at first
  preview. Only open projects you trust, or run v1 in the container.
- Agent file tools reject paths that escape the project directory, including
  via symlinks, and `fetch_url` refuses loopback/link-local addresses
  (server-side fetch). The remaining surface — arbitrary shell — is the
  product, not a bug.
- The bundled image runs the server as an unprivileged user against `/data`;
  mount a named volume there and keep secrets (API keys, tokens) out of
  project files.

## Releases

Fully automated, zero manual steps:

1. **Push to `main`** → the Release workflow computes and pushes the next semver tag (`mathieudutour/github-tag-action`). Conventional commits drive the bump: `feat:` → minor, `fix:` → patch, `BREAKING CHANGE` → major (default: patch).
2. **Image** — a multi-arch (`linux/amd64` + `linux/arm64`) image is built and pushed to `ghcr.io/<owner>/v1`, tagged with the new version **and** `latest`.
3. **GitHub Release** — created for the tag with auto-generated release notes.

Manual release: **Actions → Release → Run workflow** and pick the bump (`patch` / `minor` / `major`).

## Memory usage

- The Go core is light: roughly **~50 MB** RSS idle.
- Each running preview is a real Node dev server — budget a few hundred MB **per active preview**.
- `V1_MAX_PREVIEWS` (default `3`) caps how many previews run at once; the least-recently-used ones are stopped beyond the cap.
