/** One authored choice in an ask_user question: the label the user clicks,
 * what picking it means, and an optional markdown artifact (a snippet, config or
 * mockup) the reply renders beside the list. */
export interface AskOptionDTO {
  label: string;
  description?: string;
  preview?: string;
}

/** One question in an ask_user questionnaire. Older backends/turn records send
 * options as bare strings, so both shapes are accepted. */
export interface AskQuestionDTO {
  question: string;
  options?: (string | AskOptionDTO)[];
  multi?: boolean;
}

export interface AuthStatus {
  authRequired: boolean;
  authenticated: boolean;
  setupRequired: boolean;
  oidcEnabled: boolean;
  signupEnabled: boolean;
  user: { username: string; isAdmin: boolean; oidcUser?: boolean } | null;
}

export interface UserInfo {
  id: string;
  username: string;
  isAdmin: boolean;
  /** True when the account authenticates via OIDC (no local password). */
  oidc?: boolean;
  createdAt: number;
}

/** One chat thread of a project. */
export interface ChatSession {
  id: string;
  name: string;
  createdAt: number;
  /** Unix seconds when the agent last finished a turn here; 0 if it never has. */
  lastTurnAt?: number;
  archived?: boolean;
}

export interface SavedProvider {
  id: string;
  name: string;
  baseURL: string;
  model: string;
  apiKeySet: boolean;
  /**
   * A short prefix of the stored key (never the whole key), so the UI can show
   * which key is in use. Empty when no key is set, or when the key is too short
   * to reveal a prefix of safely.
   */
  apiKeyHint?: string;
  /**
   * Switched off in Settings. The record (and its key) stays saved, but the
   * provider is not offered in the pickers and a turn asking for it is refused.
   */
  disabled?: boolean;
}

export interface LLMSettings {
  baseURL: string;
  model: string;
  apiKeySet: boolean;
  /** Short prefix of the effective key; see SavedProvider.apiKeyHint. */
  apiKeyHint?: string;
  models: ProviderModel[];
  providers: SavedProvider[];
  /** Default model used by new sessions when nothing is selected yet. */
  defaultModel?: string;
  /** ISO 4217 currency code used to display provider-supplied cost. */
  currency?: string;
}

export interface GitHubSettings {
  tokenSet: boolean;
  oauthClientId: string;
  /** True when the OAuth client ID comes from an env var (read-only UI). */
  oauthClientIdFromEnv?: boolean;
  /** True when an OAuth client secret is configured (needed for redirect flow). */
  oauthClientSecretSet?: boolean;
  /** True when the client secret comes from an env var (read-only UI). */
  oauthClientSecretFromEnv?: boolean;
  source: 'oauth' | 'pat' | 'env' | null;
}

export type PermissionMode = 'ask' | 'auto' | 'yolo';

/** How the harness advertises tools: every schema up front, or on demand. */
export type ToolExposure = 'all' | 'search';

/**
 * The Appearance page, account-scoped: the server is the source of truth, and
 * the SPA keeps a localStorage mirror so the first paint (the theme) and the
 * synchronous layout reads do not wait on a fetch.
 */
export interface AppearanceSettings {
  theme: string;
  chatSide: 'left' | 'right';
  chatTabs: { order: string[]; hidden: string[] };
  composerButtons: { order: string[]; hidden: string[] };
  jsonPretty: boolean;
  toolCallsCollapsed: boolean;
  thinkingCollapsed: boolean;
}

export interface Settings {
  llm: LLMSettings;
  github: GitHubSettings;
  vercel: VercelSettings;
  auth: { disabled: boolean };
  mcp: MCPServer[];
  skills: InstalledSkill[];
  permissionMode: PermissionMode;
  rewindApproval: boolean;
  defaultThinking: string;
  toonEnabled: boolean;
  memoryAutoCapture: boolean;
  /** How the harness advertises tools: 'all' up front, or 'search' on demand. */
  toolExposure: ToolExposure;
  /** Builtin agent tool names the user disabled in Tools & permissions. */
  disabledTools?: string[];
  /** LangSearch key state for the web_search tool; the key itself is never sent. */
  webSearch?: { keySet: boolean; keyHint: string };
  /** Memory retrieval's embedding provider; the key itself is never sent. */
  embedding?: EmbeddingSettings;
  /** Per-user turn timeouts in minutes (0 = disabled). */
  turnTimeouts?: { soft: number; hard: number };
  /** Terminal font size in px. */
  terminalFontSize?: number;
  /** Terminal output wrapping on/off. */
  terminalWrap?: boolean;
  autoPushDefault?: boolean;
  /** Compaction threshold in percent of the context window (e.g. 80). */
  contextThreshold: number;
  /** Days an idle ephemeral chat is kept before it is archived (0 = never). */
  ephemeralArchiveDays: number;
  /** Account-scoped appearance: theme, chat side, tab bar, chat rendering. */
  appearance: AppearanceSettings;
  /** System prompt override shown in Settings (empty = the built-in base). */
  systemPrompt: string;
  version: string;
  commit: string;
}

export interface VercelSettings {
  tokenSet: boolean;
  oauthClientId: string;
  clientSecretSet: boolean;
  source: 'oauth' | 'pat' | 'env' | null;
}

export interface VercelDeployment {
  id: string;
  state: string; // readyState: READY / BUILDING / ERROR / ...
  url: string;
  createdAt: number; // unix ms
  production: boolean;
}

export type VercelActiveDeploy =
  | (VercelDeployment & { error?: string })
  | { state: string; error?: string }
  | null;

export interface VercelDeploymentsResponse {
  connected: boolean;
  active: VercelActiveDeploy | null;
  recent: VercelDeployment[];
  error?: string;
}

export interface VercelUserInfo {
  connected: boolean;
  login?: string;
  error?: string;
}

export interface ProviderModel {
  id: string;
  name: string;
  /** Model accepts image input (vision) per models.dev. */
  imageInput?: boolean;
  /** Thinking support per models.dev (reasoning models; levels and default when published). */
  reasoning?: { effort?: boolean; levels?: string[]; default?: string };
  /** Context window in tokens, when models.dev publishes one. */
  context?: number;
}

export interface Provider {
  id: string;
  name: string;
  baseURL: string;
  keyHint: string;
  doc: string;
  models: ProviderModel[];
  added?: boolean;
}

export interface ProvidersResponse {
  source: string;
  providers: Provider[];
}

export interface ProvidersSearchResult {
  providers: Provider[];
}

export interface ProviderAddResult {
  ok: boolean;
  existing?: boolean;
  provider?: Provider;
  error?: string;
}

export interface ProvidersRefreshResult {
  ok: boolean;
  count?: number;
  error?: string;
}

export interface DeviceFlowStart {
  flowId: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export interface DeviceFlowPoll {
  status: 'pending' | 'slow_down' | 'denied' | 'expired' | 'error' | 'complete';
  login?: string;
  error?: string;
}

/** One GitHub OAuth scope from GitHub's docs, fetched by the server. */
export interface GitHubScope {
  name: string;
  description: string;
}

export interface GitHubScopesResponse {
  scopes: GitHubScope[];
  selected: string[];
}

export interface PreviewInfo {
  running: boolean;
  url: string;
}

/** One entry of the user's named system prompt library. */
export interface SystemPrompt {
  id: string;
  name: string;
  content: string;
}

/** One global credential in the user's credential store. */
export interface Credential {
  id: string;
  name: string;
  /** Secret value (present in the Settings editor; omitted in project metadata). */
  value?: string;
  env: string;
  autoEnabled: boolean;
  /** True for a credential scoped to one project rather than the global library. */
  project?: boolean;
  disabled?: boolean;
}

/** A credential's metadata and effective state in one project (never its value). */
export interface ProjectCredential {
  id: string;
  name: string;
  env: string;
  autoEnabled: boolean;
  enabled: boolean;
  project?: boolean;
}

export interface ProjectCredentialInput {
  id?: string;
  name: string;
  value?: string;
  env?: string;
  disabled?: boolean;
}

/** A skill's metadata and effective state in one project. */
export interface ProjectSkill {
  id: string;
  name: string;
  description: string;
  dir: string;
  builtin?: boolean;
  /** The skill's global enabled default. */
  globalEnabled: boolean;
  /** Effective state in this project (project override beats the global default). */
  enabled: boolean;
}

/** An MCP server's metadata and effective state in one project. */
export interface ProjectMCP {
  id: string;
  name: string;
  type: 'stdio' | 'http';
  url?: string;
  command?: string;
  /** The server's global enabled default. */
  globalEnabled: boolean;
  /** Effective state in this project (project override beats the global default). */
  enabled: boolean;
}

export interface Project {
  id: string;
  name: string;
  repoUrl: string;
  previewCommand?: string;
  defaultPreviewCommand?: string;
  instructions?: string;
  /** Named system prompt this project runs; absent inherits the account default. */
  promptId?: string;
  autoPush: boolean;
  previewDisabled?: boolean;
  /** Effective Vercel state: selector "on", or "auto" with a vercel.json present. Server-computed. */
  vercelEnabled: boolean;
  /** Deploy selector: "auto" (default — button only when a vercel.json exists), "on" (always), "off" (never, including the agent tools). */
  vercelMode?: 'auto' | 'on' | 'off';
  /** Whether the workspace has a vercel.json (drives the auto selector). */
  hasVercelJson?: boolean;
  /** Linked Vercel project name, once a deploy or import has established it. */
  vercelProject?: string;
  /** Ephemeral scratch chat: grouped at the top of the dashboard and archived 24h after its last activity. */
  ephemeral?: boolean;
  /** "auto" (default) shows the GitHub tab only when repoUrl is a GitHub repo. */
  githubTab?: 'auto' | 'on' | 'off';
  preview: PreviewInfo;
  updatedAt: string;
}

export type ProjectTemplate = 'vite-react' | 'static' | 'empty';

export interface FileEntry {
  name: string;
  path: string;
  type: string; // "file" | "dir"
  size: number;
}

export interface ChatUsage {
  input: number;
  output: number;
  model?: string;
  /** Provider-supplied cost for this turn, in the user's configured currency. */
  cost?: number;
  /** Prompt tokens the provider served from its prompt cache, when it reports them. */
  cached?: number;
  /** Final-round prompt size (the real context-window fill), when reported. */
  context?: number;
}

export interface ContextUsage {
  used: number;
  budget: number;
  /** Token count at which compaction is recommended. */
  threshold: number;
}

/** One metered bucket of a plan: a rolling few-hour window, a week, a month. */
export interface ProviderUsageWindow {
  /** The provider's own name for the bucket ("rolling", "weekly", ...). */
  key: string;
  /** Human label ("5 hour", "Weekly", ...). */
  label: string;
  /** Spent share of the allowance, 0..100. */
  percent: number;
  /** Provider verdict when it sends one ("ok", "exhausted", ...). */
  status?: string;
  /** When the bucket rolls over, ISO timestamp. */
  resetsAt?: string;
}

/**
 * A provider's own plan usage — what a subscription reports instead of
 * per-token pricing. `supported: false` means the endpoint publishes none, so
 * the composer's usage button renders disabled.
 */
export interface ProviderUsage {
  supported: boolean;
  providerId?: string;
  /** The endpoint family that answered (e.g. "opencode-zen"). */
  provider?: string;
  windows?: ProviderUsageWindow[];
  fetchedAt?: string;
  /** Why the read failed; the button stays live so the reason can be shown. */
  error?: string;
}

export interface Todo {
  title: string;
  done: boolean;
  /** The current marker. `done` is the older shape, still accepted. */
  status?: 'pending' | 'in_progress' | 'done';
}

export interface Memory {
  id: number;
  content: string;
  enabled: boolean;
  createdAt: number;
  /** Comma-separated short technical labels; matched separately from the prose. */
  tags?: string;
}

/**
 * The embedding provider backing memory retrieval. `enabled` is the server's own
 * verdict — a provider and model with no usable endpoint is not enabled, so the
 * UI can explain the fallback rather than pretending embeddings are running.
 */
export interface EmbeddingSettings {
  provider: string;
  model: string;
  baseUrl: string;
  keySet: boolean;
  keyHint: string;
  /** Vector width for the configured model, 0 when the model is unknown. */
  dims: number;
  /** A native model's files are on disk, so it won't be fetched again. */
  downloaded: boolean;
  enabled: boolean;
}

export interface ChatAttachmentMeta {
  name: string;
  mime: string;
  kind: 'text' | 'image';
  size: number;
}

export interface ChatMessage {
  id: string;
  role: string;
  content: string;
  tool?: unknown;
  reasoning?: string;
  usage?: ChatUsage;
  model?: string;
  attachments?: ChatAttachmentMeta[];
  createdAt: string;
}

export type ChatEvent =
  | { type: 'user_message'; messageId?: number }
  | { type: 'delta'; text: string; replace?: boolean; turn_id?: string }
  | { type: 'reasoning'; text: string; replace?: boolean; turn_id?: string }
  | { type: 'info'; text: string }
  /** A block the transcript keeps: a compaction, a turn the app rewrote. */
  | { type: 'notice'; messageId?: number; text: string }
  | { type: 'tool_start'; name: string; detail: string }
  | { type: 'tool_end'; name: string; ok: boolean; detail: string; display?: unknown }
  | { type: 'delegate_started'; detail: string }
  | { type: 'todos'; todos: Todo[] }
  | { type: 'memories'; memories: Memory[] }
  | { type: 'permission_request'; requestId: string; tool: string; detail: string }
  /** "more" means the run continues: a queued message becomes the next turn. */
  | { type: 'done'; usage?: ChatUsage; more?: boolean; messageId?: number }
  | { type: 'context'; usage?: ChatUsage }
  | { type: 'error'; error: string; messageId?: number }
  | {
      type: 'question_request';
      requestId: string;
      text?: string;
      options?: string[];
      multi?: boolean;
      questions?: AskQuestionDTO[];
    }
  | { type: 'project_renamed'; text?: string }
  | { type: 'session_renamed'; text?: string }
  | {
      type: 'injected_message';
      messageId?: number;
      text?: string;
      attachments?: ChatAttachmentMeta[];
      /** 'background' when the injected message is a finished background job. */
      tool?: string;
      /**
       * The marker the row is persisted with, i.e. who wrote it: '' for the
       * reader, a reserved marker for anything the app wrote. Authoritative —
       * `tool` is only a hint for the row's styling.
       */
      toolJson?: string;
    }
  | { type: 'background_started'; text?: string }
  | { type: 'background_done'; text?: string }
  /**
   * The watch endpoint starts every connection with this frame: `count` says
   * how many of the frames that follow are the run's event-history replay.
   * Reaching the end of the replay is the client's cue to converge on the
   * persisted transcript — a turn watched from the middle otherwise keeps
   * the replay's duplicate rows until the run finishes.
   */
  | { type: 'replay_count'; count: number };

/**
 * A detached command the agent started with run_command_background and that is
 * still running. Finished jobs are not served by the API: their output is
 * already in the transcript as the "[Background #…] finished" row.
 */
export interface BackgroundJob {
  id: string;
  command: string;
  /** Unix seconds, for ordering the list oldest first. */
  startedAt: number;
}

export interface MCPServer {
  id: string;
  name: string;
  command: string;
  args: string[];
  /** Set for a remote server reached over the streamable HTTP transport. */
  url?: string;
  /** Missing means enabled (servers saved before the toggle existed). */
  enabled?: boolean;
}

export interface MCPServerStatus {
  id: string;
  name: string;
  connected: boolean;
  toolCount: number;
}

export interface InstalledSkill {
  id: string;
  name: string;
  author: string;
  description: string;
  githubUrl: string;
  skillsmpUrl?: string;
  dir: string;
  enabled: boolean;
  builtin?: boolean;
}

/** A v1 extension: a JS module the sidecar loads to add tools, prompt sections
 *  or hooks to the agent. Extensions are how v1 extends itself. */
export interface InstalledExtension {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  /** Bundled with v1: it can be disabled, never deleted. */
  builtin?: boolean;
  /** The extension's version (e.g. 1.2.0). */
  version?: string;
  /** One line describing what changed in this version. */
  changelog?: string;
  createdAt?: string;
  updatedAt?: string;
  /** Why the sidecar could not load it, when it could not. */
  errors?: string[];
  /** The settings fields the extension declares. Absent when it declares none. */
  settings?: ExtensionSettingField[];
  /** Saved values, with the declared defaults filled in. */
  values?: Record<string, string | boolean | number>;
}

/**
 * One settings field an extension declares, rendered as a form in its popup.
 *
 * The declaration lives in the extension's own module (`settings: [...]`), which
 * is why the agent can add a configurable option at the same time as it writes
 * the code that reads it.
 */
export interface ExtensionSettingField {
  key: string;
  type: 'text' | 'checkbox' | 'textarea' | 'number';
  label?: string;
  help?: string;
  default?: string | boolean | number;
}

/** How an extension wants one of its tool calls presented. */
export interface ExtensionToolDisplay {
  /** Shown instead of the tool's name. */
  title?: string;
  /** A name from v1's icon set. */
  icon?: string;
  /** Template for the chip's trailing text; `{field}` reads an argument. */
  summary?: string;
}

/** One tool an extension contributes, as the harness reports it. */
export interface LoadedTool {
  name: string;
  description?: string;
  display?: ExtensionToolDisplay;
}

/** One extension the sidecar actually loaded, as the harness reports it. */
export interface LoadedExtension {
  id: string;
  name: string;
  tools: string[];
  /** Name, description and display metadata per tool. */
  toolDetails?: LoadedTool[];
  sections: string[];
  display?: Record<string, ExtensionToolDisplay>;
}

/**
 * A name two extensions both claim, or an extension tool that shadows a host
 * tool. The sidecar reports these so a duplicate does not silently win.
 */
export interface ExtensionConflict {
  kind: 'tool' | 'section' | 'title';
  name: string;
  /** The extensions involved; "builtin" stands for a host tool. */
  ids: string[];
}

export interface SkillSearchResult {
  id: string;
  name: string;
  author: string;
  description: string;
  githubUrl: string;
  skillsmpUrl?: string;
  stars?: number;
  branch: string;
  sourcePath: string;
  owner: string;
  repo: string;
  builtin?: boolean;
  dir?: string;
}

export interface PreviewStatus {
  running: boolean;
  url: string;
  logs: string;
  revision: number;
}

export interface GitHubRepo {
  name: string;
  fullName: string;
  url: string;
  private: boolean;
  updatedAt: string;
}

export interface GitStatus {
  isRepo: boolean;
  branch?: string;
  modified: number;
  untracked: number;
  ahead?: number;
  behind?: number;
  repoUrl?: string;
}

export interface GitCommit {
  hash: string;
  short: string;
  message: string;
  author: string;
  time: number;
}

export interface GitFileChange {
  path: string;
  status: 'modified' | 'added' | 'deleted' | 'untracked';
  old: string;
  new: string;
  binary?: boolean;
  truncated?: boolean;
}

export interface GitInfo {
  isRepo: boolean;
  branch?: string;
  branches?: string[];
  commits?: GitCommit[];
}

export interface PushResult {
  committed: boolean;
  pushed: boolean;
  summary: string;
}

export interface GitHubWorkflowRun {
  id: number;
  name: string;
  display_title: string;
  head_branch: string;
  event: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  html_url: string;
}

export interface GitHubWorkflows {
  owner: string;
  repo: string;
  count: number;
  workflows: GitHubWorkflowRun[];
}

export interface GitHubContainerImage {
  name: string;
  visibility: string;
  url: string;
  created_at: string;
  updated_at: string;
  full: string;
  /** Published tag versions of this image (e.g. v0.42.0, latest). Older
   * backends may omit this. */
  tags?: string[];
}

export interface GitHubImages {
  owner: string;
  count: number;
  /** How many newest tags the backend returns per image. */
  limit?: number;
  /** Total tags the registry holds for the image, before that cap. */
  totalTags?: number;
  images: GitHubContainerImage[];
}

export interface GitHubRelease {
  id: number;
  tagName: string;
  name: string;
  htmlUrl: string;
  publishedAt: string;
  createdAt: string;
  prerelease: boolean;
}

export interface GitHubReleases {
  owner: string;
  repo: string;
  releases: GitHubRelease[];
}

/**
 * A sub-agent's durable transcript, fetched on demand for the delegate tool's
 * transcript dialog. The shape is the sidecar's raw `conversation.entries`
 * page: application-facing `kind` plus the model-facing `model` messages.
 */
export type DelegateContentPart =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string }
  | { type: 'image'; mimeType: string; data: string };

export type DelegateToolCall = {
  type: 'toolCall';
  id: string;
  name: string;
  arguments?: Record<string, unknown>;
};

export type DelegateMessage =
  | { role: 'user'; content: string | DelegateContentPart[] }
  | { role: 'assistant'; content: Array<DelegateContentPart | DelegateToolCall> }
  | {
      role: 'toolResult';
      toolCallId: string;
      toolName: string;
      content: DelegateContentPart[];
      isError?: boolean;
    };

export interface DelegateTranscriptEntry {
  id: string;
  kind: string;
  model?: DelegateMessage[];
}

export interface DelegateTranscript {
  conversationId: string;
  items: DelegateTranscriptEntry[];
  cursor?: string | null;
}
