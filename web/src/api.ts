import { lsSet } from './storage';
import type {
  AppearanceSettings,
  AskQuestionDTO,
  AuthStatus,
  BackgroundJob,
  ChatAttachmentMeta,
  ChatEvent,
  ChatMessage,
  ChatSession,
  ContextUsage,
  Credential,
  DelegateTranscript,
  SystemPrompt,
  DeviceFlowPoll,
  DeviceFlowStart,
  ExtensionConflict,
  FileEntry,
  GitFileChange,
  GitHubRepo,
  GitHubScopesResponse,
  GitStatus,
  GitInfo,
  GitHubWorkflows,
  GitHubImages,
  GitHubReleases,
  InstalledExtension,
  InstalledSkill,
  MCPServer,
  MCPServerStatus,
  PermissionMode,
  PreviewStatus,
  ProjectCredential,
  ProjectCredentialInput,
  ProjectMCP,
  ProviderUsage,
  Project,
  Provider,
  ProviderAddResult,
  ProvidersRefreshResult,
  ProvidersResponse,
  ProvidersSearchResult,
  PushResult,
  Settings,
  SkillSearchResult,
  Memory,
  Todo,
  UserInfo,
  VercelDeploymentsResponse,
  VercelUserInfo,
  ProjectSkill,
} from './types';
import type { LoadedExtension } from './types';
import { debugBreadcrumb, debugError } from './debuglog';

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

// ---- client-side caches ----

const PROVIDERS_CACHE_KEY = 'v1.providersCache';
const PROVIDERS_CACHE_AT_KEY = 'v1.providersCacheAt';
const PROVIDERS_CACHE_TTL = 6 * 60 * 60 * 1000; // 6 hours

let providersCache: { data: Provider[]; at: number } | null = null;

function readProvidersCache(): { data: Provider[]; at: number } | null {
  if (providersCache) return providersCache;
  try {
    const at = Number(localStorage.getItem(PROVIDERS_CACHE_AT_KEY) ?? '0');
    const raw = localStorage.getItem(PROVIDERS_CACHE_KEY);
    if (!raw || !at) return null;
    return { data: JSON.parse(raw) as Provider[], at };
  } catch {
    return null;
  }
}

// The catalog payload runs ~1.2MB — caching it whole filled half of iOS's
// ~2.5M-character origin quota and left the chat caches to overflow it, which
// turned every keystroke into a QuotaExceededError. Past this, the cache is
// memory-only: it is an optimization, and the providers fetch runs on every
// open of the picker anyway.
const PROVIDERS_CACHE_MAX = 600_000;

function writeProvidersCache(data: Provider[]): void {
  providersCache = { data, at: Date.now() };
  try {
    const raw = JSON.stringify(data);
    if (raw.length <= PROVIDERS_CACHE_MAX) {
      lsSet(PROVIDERS_CACHE_KEY, raw);
      lsSet(PROVIDERS_CACHE_AT_KEY, String(Date.now()));
    }
  } catch {
    // storage unavailable — in-memory only
  }
}

const CTX_USAGE_TTL = 10 * 1000;

let ctxUsageCache: { key: string; at: number; data: ContextUsage } | null = null;

// Plan usage is metered per window, so it changes slowly: a minute of cache is
// well inside the granularity of the numbers, and it keeps the composer from
// polling the provider's rate-limit endpoint on every render.
const USAGE_TTL = 60 * 1000;

let usageCache: { key: string; at: number; data: ProviderUsage } | null = null;

// Storage key for the persisted thinking-metadata cache (ChatPane). Kept
// here so clearClientCaches can drop it.
export const THINKING_META_KEY = 'v1.thinkingMeta';

// Clears the client-side caches — provider catalog, thinking metadata,
// context usage — so the next use refetches. Settings and preferences are
// not touched.
export function clearClientCaches(): void {
  providersCache = null;
  ctxUsageCache = null;
  usageCache = null;
  try {
    localStorage.removeItem(PROVIDERS_CACHE_KEY);
    localStorage.removeItem(PROVIDERS_CACHE_AT_KEY);
    localStorage.removeItem(THINKING_META_KEY);
  } catch {
    // ignore (private mode etc.)
  }
}

// Drops only the provider catalog cache. Called automatically whenever
// provider configuration changes (settings save / add / remove), so a newly
// added custom provider's model list populates on the next fetch without
// having to clear caches manually.
export function expireProvidersCache(): void {
  providersCache = null;
  try {
    localStorage.removeItem(PROVIDERS_CACHE_KEY);
    localStorage.removeItem(PROVIDERS_CACHE_AT_KEY);
  } catch {
    // ignore (private mode etc.)
  }
}

function redirectToLogin(): void {
  const p = window.location.pathname;
  if (p !== '/login' && p !== '/setup') {
    window.location.href = '/login';
  }
}

async function parseError(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: string };
    if (data && typeof data.error === 'string' && data.error) return data.error;
  } catch {
    // not JSON — fall through to status text
  }
  return res.statusText || `Request failed (${res.status})`;
}

async function requestResponse(path: string, init: RequestInit = {}): Promise<Response> {
  const method = init.method ?? 'GET';
  const started = Date.now();
  let res: Response;
  try {
    res = await fetch(path, { credentials: 'same-origin', ...init });
  } catch (e) {
    // iOS Safari can reject a request with "Load failed" right after the app
    // returns from the background. Retry idempotent requests once so a poll
    // doesn't surface a spurious error.
    const idempotent = method === 'GET' || method === 'HEAD';
    const aborted = init.signal?.aborted || (e instanceof DOMException && e.name === 'AbortError');
    if (idempotent && !aborted) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      try {
        res = await fetch(path, { credentials: 'same-origin', ...init });
      } catch (retryErr) {
        debugError('fetch', retryErr, { path, method });
        throw retryErr;
      }
    } else {
      // A malformed URL throws here; the path is the only record of which one
      // it was. Re-throw the original error unchanged.
      debugError('fetch', e, { path, method });
      throw e;
    }
  }
  if (res.status === 401) {
    redirectToLogin();
    throw new ApiError('Unauthorized', 401);
  }
  if (!res.ok) {
    const message = await parseError(res);
    debugBreadcrumb('api', `${method} ${path} → ${res.status}`, {
      ms: Date.now() - started,
      error: message,
    });
    throw new ApiError(message, res.status);
  }
  debugBreadcrumb('api', `${method} ${path} → ${res.status}`, {
    ms: Date.now() - started,
  });
  return res;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await requestResponse(path, init);
  if (res.status === 204) return undefined as T;
  const ct = res.headers.get('content-type') ?? '';
  if (ct.includes('application/json')) {
    return (await res.json()) as T;
  }
  return undefined as T;
}

function post<T>(path: string, body?: unknown): Promise<T> {
  return request<T>(path, {
    method: 'POST',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function put<T>(path: string, body: unknown): Promise<T> {
  return request<T>(path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function patch<T>(path: string, body: unknown): Promise<T> {
  return request<T>(path, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export interface SavedProviderInput {
  id?: string;
  name: string;
  baseURL: string;
  model: string;
  apiKey?: string;
  /** Switch the provider off without deleting it (keeps its key). */
  disabled?: boolean;
}

export interface SettingsUpdate {
  llm?: {
    baseURL?: string;
    apiKey?: string;
    model?: string;
    defaultModel?: string;
    providers?: SavedProviderInput[];
    currency?: string;
  };
  githubToken?: string;
  githubOAuthClientId?: string;
  githubOAuthClientSecret?: string;
  vercelToken?: string;
  vercelOAuthClientId?: string;
  vercelOAuthClientSecret?: string;
  password?: string;
  mcp?: MCPServer[];
  permissionMode?: PermissionMode;
  rewindApproval?: boolean;
  defaultThinking?: string;
  toonEnabled?: boolean;
  memoryAutoCapture?: boolean;
  toolExposure?: 'all' | 'search';
  disabledTools?: string[];
  /** LangSearch API key for the web_search tool; "" clears it. */
  webSearchKey?: string;
  /** Embedding provider for memory retrieval; "" clears a field. */
  embedding?: { provider?: string; model?: string; baseUrl?: string; apiKey?: string };
  turnTimeouts?: { soft: number; hard: number };
  terminalFontSize?: number;
  terminalWrap?: boolean;
  autoPushDefault?: boolean;
  contextThreshold?: number;
  ephemeralArchiveDays?: number;
  systemPrompt?: string;
  /** Appearance page knobs, merged one at a time — omit a key to leave it alone. */
  appearance?: Partial<AppearanceSettings>;
}

export const api = {
  // Auth
  getAuthStatus: () => request<AuthStatus>('/api/auth/status'),
  login: (username: string, password: string) =>
    post<void>('/api/auth/login', { username, password }),
  setup: (username: string, password: string) =>
    post<void>('/api/auth/setup', { username, password }),
  signup: (username: string, password: string) =>
    post<void>('/api/auth/signup', { username, password }),
  logout: () => post<void>('/api/auth/logout'),
  listUsers: () => request<UserInfo[]>('/api/users'),
  createUser: (username: string, password: string, isAdmin: boolean) =>
    post<void>('/api/users', { username, password, isAdmin }),
  updateUser: (id: string, patch: { password?: string; isAdmin?: boolean }) =>
    request<UserInfo>(`/api/users/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  deleteUser: (id: string) => request<void>(`/api/users/${id}`, { method: 'DELETE' }),

  // Settings
  getSettings: () => request<Settings>('/api/settings'),
  updateSettings: (body: SettingsUpdate) => {
    if (body && 'llm' in body) expireProvidersCache(); // provider config changed
    return put<void>('/api/settings', body);
  },
  /** Checks an embedding provider, downloading a native model on first use. */
  testEmbedding: (body: { provider?: string; model?: string }) =>
    request<{ ok: boolean; error?: string; dims?: number }>('/api/settings/test-embedding', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  oidcSettings: () =>
    request<{
      issuer: string;
      clientId: string;
      clientSecretSet: boolean;
      callbackUri: string;
      allowedEmails: string;
      enabled: boolean;
      issuerFromEnv?: boolean;
      clientIdFromEnv?: boolean;
      clientSecretFromEnv?: boolean;
      callbackUriFromEnv?: boolean;
      allowedEmailsFromEnv?: boolean;
    }>('/api/settings/oidc'),
  oidcSettingsSave: (body: {
    issuer?: string;
    clientId?: string;
    clientSecret?: string;
    callbackUri?: string;
    allowedEmails?: string;
  }) => post<{ enabled: boolean }>('/api/settings/oidc', body),
  testLLM: (opts?: { baseURL?: string; apiKey?: string; model?: string }) =>
    post<{ ok: boolean; error?: string }>('/api/settings/test-llm', opts),

  // LLM providers
  // The models.dev catalog is large and changes rarely — cache it (memory +
  // localStorage, 6h) so opening projects doesn't refetch it every time.
  // Any provider configuration change (settings save / add / remove) calls
  // expireProvidersCache, so a new custom provider's models are fetched live
  // on the next call instead of staying stale until the TTL or a manual clear.
  getProviders: async () => {
    const cached = readProvidersCache();
    if (cached && Date.now() - cached.at < PROVIDERS_CACHE_TTL) {
      return { source: 'cache', providers: cached.data };
    }
    const r = await request<ProvidersResponse>('/api/providers');
    writeProvidersCache(r.providers);
    return r;
  },
  refreshProviders: () => post<ProvidersRefreshResult>('/api/providers/refresh'),  providerThinking: (providerId: string, model: string) =>
    request<{ levels: string[]; off: boolean }>(
      `/api/providers/thinking?providerId=${encodeURIComponent(providerId)}&model=${encodeURIComponent(model)}`,
    ),
  // Plan usage: how much of the provider's own allowance is spent (5 hour,
  // weekly, monthly). The server discovers the endpoint from the base URL, so a
  // provider that publishes none answers supported:false rather than erroring.
  // Cached briefly because the composer re-renders while a turn streams.
  providerUsage: async (providerId?: string, force = false) => {
    const key = providerId ?? '';
    if (!force && usageCache && usageCache.key === key && Date.now() - usageCache.at < USAGE_TTL) {
      return usageCache.data;
    }
    const q = new URLSearchParams();
    if (providerId) q.set('providerId', providerId);
    if (force) q.set('force', '1');
    const qs = q.toString();
    const data = await request<ProviderUsage>(`/api/providers/usage${qs ? `?${qs}` : ''}`);
    usageCache = { key, at: Date.now(), data };
    return data;
  },
  searchProviders: (query: string) =>
    request<ProvidersSearchResult>(`/api/providers/search?q=${encodeURIComponent(query)}`),  addProvider: (id: string) => {
    expireProvidersCache();
    return post<ProviderAddResult>('/api/providers/add', { id });
  },
  removeProvider: (id: string) => {
    expireProvidersCache();
    return post<void>('/api/providers/remove', { id });
  },

  // Projects
  listProjects: () => request<Project[]>('/api/projects'),
  activeProjects: () => request<{ active: string[]; sessions: string[] }>('/api/projects/active'),
  archivedProjects: () =>
    request<{ id: string; name: string; ephemeral: boolean; updatedAt: number }[]>(
      '/api/projects/archived',
    ),
  archiveProject: (id: string) => post<void>(`/api/projects/${id}/archive`, {}),
  unarchiveProject: (id: string) => post<void>(`/api/projects/${id}/unarchive`, {}),
  createProject: (body: { name?: string; description?: string; ephemeral?: boolean }) =>
    post<Project>('/api/projects', body),
  getProject: (id: string) => request<Project>(`/api/projects/${id}`),

  // Named system prompts. The library is per user; a project can pick one,
  // otherwise the account's active prompt runs. `fallback` is the user's edit of
  // the default prompt ("" means untouched — `default` is what a reset returns
  // to).
  getPrompts: () =>
    request<{
      prompts: SystemPrompt[];
      activeId: string;
      fallback: string;
      default: string;
      effective: string;
    }>('/api/prompts'),
  savePrompts: (body: { prompts: SystemPrompt[]; activeId: string; fallback?: string }) =>
    put<{ prompts: SystemPrompt[]; activeId: string; fallback: string }>('/api/prompts', body),

  // Global credential store: secrets handed to agent commands as environment
  // variables, never to model providers.
  getCredentials: () => request<{ credentials: Credential[] }>('/api/credentials'),
  saveCredentials: (credentials: Credential[]) =>
    put<{ credentials: Credential[] }>('/api/credentials', { credentials }),
  getProjectCredentials: (projectId: string) =>
    request<{ credentials: ProjectCredential[] }>(`/api/projects/${projectId}/credentials`),
  saveProjectCredentials: (
    projectId: string,
    body: { toggles?: Record<string, boolean>; credentials?: ProjectCredentialInput[] },
  ) =>
    put<{ credentials: ProjectCredential[] }>(`/api/projects/${projectId}/credentials`, body),
  getProjectSkills: (projectId: string) =>
    request<{ skills: ProjectSkill[] }>(`/api/projects/${projectId}/skills`),
  saveProjectSkills: (projectId: string, toggles: Record<string, boolean>) =>
    put<{ skills: ProjectSkill[] }>(`/api/projects/${projectId}/skills`, { toggles }),
  getProjectMCP: (projectId: string) =>
    request<{ servers: ProjectMCP[] }>(`/api/projects/${projectId}/mcp`),
  saveProjectMCP: (projectId: string, toggles: Record<string, boolean>) =>
    put<{ servers: ProjectMCP[] }>(`/api/projects/${projectId}/mcp`, { toggles }),
  updateProject: (id: string, body: { name?: string; previewCommand?: string; instructions?: string; promptId?: string; repoUrl?: string; autoPush?: boolean; previewDisabled?: boolean; vercelEnabled?: boolean; vercelMode?: 'auto' | 'on' | 'off'; githubTab?: 'auto' | 'on' | 'off'; ephemeral?: boolean }) =>
    patch<Project>(`/api/projects/${id}`, body),
  deleteProject: (id: string) => request<void>(`/api/projects/${id}`, { method: 'DELETE' }),
  importProject: (repoUrl: string, name?: string) =>
    post<Project>('/api/projects/import', name ? { repoUrl, name } : { repoUrl }),

  // Files
  listFiles: (id: string, path: string, recursive = false) =>
    request<{ entries: FileEntry[] }>(
      `/api/projects/${id}/files?path=${encodeURIComponent(path)}${recursive ? '&recursive=true' : ''}`,
    ),
  listAllFiles: (id: string) =>
    request<{ entries: FileEntry[] }>(`/api/projects/${id}/files?recursive=true`),
  readFile: (id: string, path: string) =>
    request<{ content: string }>(`/api/projects/${id}/file?path=${encodeURIComponent(path)}`),
  writeFile: (id: string, path: string, content: string) =>
    put<void>(`/api/projects/${id}/file`, { path, content }),
  deleteFile: (id: string, path: string) =>
    request<void>(`/api/projects/${id}/file?path=${encodeURIComponent(path)}`, { method: 'DELETE' }),

  // Chat history (streaming lives in streamChat below)
  // ---- Web Push ----
  pushVapid: () => request<{ publicKey: string }>('/api/push/vapid'),
  pushSubscribe: (body: { endpoint: string; p256dh: string; auth: string; userAgent: string }) =>
    post<void>('/api/push/subscribe', body),
  pushUnsubscribe: (endpoint: string) => post<void>('/api/push/unsubscribe', { endpoint }),
  pushTest: () => post<{ devices: number }>('/api/push/test'),

  getMessages: (id: string, sessionId: string) =>
    request<ChatMessage[]>(`/api/projects/${id}/messages?sessionId=${encodeURIComponent(sessionId)}`),
  // One page of history, newest last. `before` walks backwards from a message
  // id, so a long chat opens with only its last page and older turns stream in
  // as the reader scrolls up.
  getMessagesPage: (id: string, sessionId: string, limit: number, before?: number) => {
    const q = new URLSearchParams({ sessionId, limit: String(limit) });
    if (before && before > 0) q.set('before', String(before));
    return request<{ messages: ChatMessage[]; hasMore: boolean }>(
      `/api/projects/${id}/messages?${q.toString()}`,
    );
  },
  getDelegateMessages: (id: string, conversationId: string) =>
    request<DelegateTranscript>(
      `/api/projects/${id}/delegate/${encodeURIComponent(conversationId)}/messages`,
    ),
  // Chat sessions: independent threads per project.
  listSessions: (id: string) =>
    request<{ sessions: ChatSession[] }>(`/api/projects/${id}/sessions`),
  createSession: (id: string, name?: string) =>
    post<{ session: ChatSession }>(`/api/projects/${id}/sessions`, { name }),
  // Fork copies the session's transcript into a new thread, leaving the
  // original untouched so the conversation can go two ways.
  forkSession: (id: string, sessionId: string, name?: string) =>
    post<{ session: ChatSession }>(`/api/projects/${id}/sessions/${sessionId}/fork`, { name }),
  renameSession: (id: string, sessionId: string, name: string) =>
    post<void>(`/api/projects/${id}/sessions/${sessionId}/rename`, { name }),
  archiveSession: (id: string, sessionId: string) =>
    post<void>(`/api/projects/${id}/sessions/${sessionId}/archive`),
  unarchiveSession: (id: string, sessionId: string) =>
    post<void>(`/api/projects/${id}/sessions/${sessionId}/unarchive`),
  deleteSession: (id: string, sessionId: string, onlyIfEmpty = false) =>
    request<void>(
      `/api/projects/${id}/sessions/${sessionId}${onlyIfEmpty ? '?ifEmpty=1' : ''}`,
      { method: 'DELETE' },
    ),
  // Context usage refreshes after every turn, but the value is stable for a
  // few seconds — cache it briefly so popup opens and re-renders don't
  // refetch it. force skips the cache (used right after a turn completes).
  contextUsage: async (id: string, sessionId: string, model?: string, providerId?: string, force = false) => {
    const q = new URLSearchParams();
    q.set('sessionId', sessionId);
    if (model) q.set('model', model);
    if (providerId) q.set('providerId', providerId);
    const qs = q.toString();
    const key = `${id}|${qs}`;
    if (!force && ctxUsageCache && ctxUsageCache.key === key && Date.now() - ctxUsageCache.at < CTX_USAGE_TTL) {
      return ctxUsageCache.data;
    }
    const data = await request<ContextUsage>(`/api/projects/${id}/context?${qs}`);
    ctxUsageCache = { key, at: Date.now(), data };
    return data;
  },
  stopChat: (id: string, sessionId: string) =>
    post<void>(`/api/projects/${id}/chat/stop?sessionId=${encodeURIComponent(sessionId)}`),
  truncateMessages: (id: string, sessionId: string, messageId: number) =>
    post<void>(`/api/projects/${id}/messages/truncate`, { id: messageId, sessionId }),
  compact: (id: string, sessionId: string) =>
    post<{ coveredMessageId: number }>(`/api/projects/${id}/compact?sessionId=${encodeURIComponent(sessionId)}`),
  chatDiagnostics: (id: string, sessionId: string) =>
    request<DiagnosticsDump>(
      `/api/projects/${id}/diagnostics?sessionId=${encodeURIComponent(sessionId)}`,
    ),
  // Mid-run send: the same endpoint either queues onto the active run (202)
  // or wins the start race and opens a normal SSE turn. Return that exact
  // response so the caller can consume it instead of parsing SSE as JSON or
  // posting the message a second time.
  queueChat: async (
    id: string,
    sessionId: string,
    message: string,
    model?: string,
    providerId?: string,
    thinking?: string,
    attachments?: ChatAttachmentInput[],
    uploadIds?: string[],
  ): Promise<{ queued?: boolean; id?: string; stream?: Response }> => {
    const res = await requestResponse(`/api/projects/${id}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message,
        sessionId,
        model,
        providerId,
        thinking,
        // A message sent while a run is active can carry files: the server keeps
        // them on the queue entry and the follow-up turn replays them.
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        ...(uploadIds && uploadIds.length > 0 ? { uploadIds } : {}),
      }),
    });
    if (res.status === 202) return (await res.json()) as { queued?: boolean; id?: string };
    return { stream: res };
  },
  chatStatus: (id: string, sessionId: string) =>
    request<{ running: boolean; lastMessageId?: number }>(
      `/api/projects/${id}/chat/status?sessionId=${encodeURIComponent(sessionId)}`,
    ),
  chatQueue: (id: string, sessionId: string) =>
    request<{
      messages: {
        id: string;
        text: string;
        position?: number;
        estimatedWaitSeconds?: number;
        queuedAt?: string;
        attachments?: ChatAttachmentMeta[];
      }[];
      steering: { id: string; text: string; attachments?: ChatAttachmentMeta[] }[];
    }>(
      `/api/projects/${id}/chat/queue?sessionId=${encodeURIComponent(sessionId)}`,
    ),
  // A queued message can outlive the run it was queued on (provider failure,
  // restart, a long absence). The server keeps it in the store; this starts
  // the oldest one as a turn and hydrates the rest behind it.
  chatQueueResume: (
    id: string,
    sessionId: string,
    model?: string,
    providerId?: string,
  ) =>
    post<{ running?: boolean; ok?: boolean; queued?: boolean }>(
      `/api/projects/${id}/chat/queue/resume?sessionId=${encodeURIComponent(sessionId)}` +
        (model ? `&model=${encodeURIComponent(model)}` : '') +
        (providerId ? `&providerId=${encodeURIComponent(providerId)}` : ''),
      {},
    ),
  // clearChatErrors drops the persisted failure rows of a session: sending
  // anything after an error means it was ignored, so it leaves the transcript.
  clearChatErrors: (id: string, sessionId: string) =>
    post<{ ok?: boolean; cleared?: number }>(
      `/api/projects/${id}/chat/errors/clear?sessionId=${encodeURIComponent(sessionId)}`,
      {},
    ),
  chatQueueReorder: (id: string, sessionId: string, ids: string[]) =>
    post<void>(`/api/projects/${id}/chat/queue/reorder`, { ids, sessionId }),
  chatQueueSteer: (id: string, sessionId: string, entryId: string) =>
    post<void>(`/api/projects/${id}/chat/queue/steer`, { id: entryId, sessionId }),
  chatQueueEdit: (id: string, sessionId: string, entryId: string, text: string) =>
    post<void>(`/api/projects/${id}/chat/queue/edit`, { id: entryId, text, sessionId }),
  chatQueueHold: (id: string, sessionId: string, entryId: string, held: boolean) =>
    post<void>(`/api/projects/${id}/chat/queue/hold`, { id: entryId, held, sessionId }),
  chatQueueDelete: (id: string, sessionId: string, entryId: string) =>
    post<void>(`/api/projects/${id}/chat/queue/delete`, { id: entryId, sessionId }),
  getTodos: (id: string) => request<{ todos: Todo[] }>(`/api/projects/${id}/todos`),
  getMemories: (id: string) => request<{ memories: Memory[] }>(`/api/projects/${id}/memories`),
  createMemory: (id: string, content: string) =>
    post<{ memories: Memory[] }>(`/api/projects/${id}/memories`, { content }),
  updateMemory: (id: string, memId: number, content: string, tags: string) =>
    put<{ memories: Memory[] }>(`/api/projects/${id}/memories/${memId}`, { content, tags }),
  toggleMemory: (id: string, memId: number, enabled: boolean) =>
    post<{ memories: Memory[] }>(`/api/projects/${id}/memories/${memId}/toggle`, { enabled }),
  deleteMemory: (id: string, memId: number) =>
    request<void>(`/api/projects/${id}/memories/${memId}`, { method: 'DELETE' }),
  askRespond: (
    id: string,
    sessionId: string,
    requestId: string,
    answers: {
      question: string;
      answer: string;
      options?: string[];
      text?: string;
    }[],
    globalNote?: string,
  ) => post<void>(`/api/projects/${id}/ask/respond`, { requestId, answers, globalNote, sessionId }),
  askPending: (id: string, sessionId: string) =>
    request<{
      pending: boolean;
      requestId?: string;
      question?: string;
      options?: string[];
      multi?: boolean;
      questions?: AskQuestionDTO[];
    }>(`/api/projects/${id}/ask/pending?sessionId=${encodeURIComponent(sessionId)}`),
  // Background jobs: the detached commands still running for a session, and
  // stopping one. A finished job is read from its transcript row instead.
  listBackground: (id: string, sessionId: string) =>
    request<{ jobs: BackgroundJob[] }>(
      `/api/projects/${id}/background?sessionId=${encodeURIComponent(sessionId)}`,
    ),
  cancelBackground: (id: string, sessionId: string, jobId: string) =>
    post<{ ok: boolean; id: string }>(`/api/projects/${id}/background/cancel`, {
      sessionId,
      jobId,
    }),

  // Preview
  getPreviewStatus: (id: string) => request<PreviewStatus>(`/api/projects/${id}/preview/status`),
  startPreview: (id: string) => post<{ url: string }>(`/api/projects/${id}/preview/start`),
  stopPreview: (id: string) => post<void>(`/api/projects/${id}/preview/stop`),

  // GitHub / git
  listGitHubRepos: () => request<GitHubRepo[]>('/api/github/repos'),
  githubUser: () => request<{ login: string; name?: string; avatarUrl?: string }>('/api/github/user'),
  githubWorkflows: (repo: string) =>
    request<GitHubWorkflows>(`/api/github/workflows?repo=${encodeURIComponent(repo)}`),
  githubImages: (repo: string) =>
    request<GitHubImages>(`/api/github/images?repo=${encodeURIComponent(repo)}`),
  githubReleases: (repo: string) =>
    request<GitHubReleases>(`/api/github/releases?repo=${encodeURIComponent(repo)}`),
  githubCreate: (id: string, name: string, isPrivate: boolean) =>
    post<void>(`/api/projects/${id}/github/create`, { name, private: isPrivate }),
  githubLink: (id: string, repoUrl: string) =>
    post<void>(`/api/projects/${id}/github/link`, { repoUrl }),
  githubPush: (id: string, message: string) =>
    post<PushResult>(`/api/projects/${id}/github/push`, { message }),
  gitStatus: (id: string) => request<GitStatus>(`/api/projects/${id}/git/status`),
  gitInfo: (id: string) => request<GitInfo>(`/api/projects/${id}/git/info`),
  gitInit: (id: string) => post<void>(`/api/projects/${id}/git/init`),
  gitBranch: (id: string, name: string) =>
    post<void>(`/api/projects/${id}/git/branch`, { name }),
  gitCheckout: (id: string, branch: string) =>
    post<void>(`/api/projects/${id}/git/checkout`, { branch }),
  gitRevert: (id: string, commit: string) =>
    post<void>(`/api/projects/${id}/git/revert`, { commit }),
  gitCommit: (id: string, message: string) =>
    post<{ ok: boolean; hash?: string }>(`/api/projects/${id}/git/commit`, { message }),
  gitPull: (id: string) => post<void>(`/api/projects/${id}/git/pull`),
  gitFetch: (id: string) => post<void>(`/api/projects/${id}/git/fetch`),
  gitDiscard: (id: string, path?: string) =>
    post<void>(`/api/projects/${id}/git/discard`, { path: path ?? '' }),
  gitStage: (id: string, path?: string) =>
    post<void>(`/api/projects/${id}/git/stage`, { path: path ?? '' }),
  gitChanges: (id: string) => request<{ changes: GitFileChange[] }>(`/api/projects/${id}/git/changes`),
  oauthDeviceStart: () => post<DeviceFlowStart>('/api/github/oauth/device/start'),
  oauthDevicePoll: (flowId: string) =>
    post<DeviceFlowPoll>('/api/github/oauth/device/poll', { flowId }),
  githubScopes: () => request<GitHubScopesResponse>('/api/github/scopes'),
  saveGitHubScopes: (scopes: string[]) =>
    post<{ selected: string[] }>('/api/github/scopes', { scopes }),

  // Vercel
  vercelUser: () => request<VercelUserInfo>('/api/vercel/user'),
  vercelDeploy: (id: string, target?: 'production') =>
    post<{ started: boolean }>(`/api/projects/${id}/vercel/deploy`, target ? { target } : {}),
  vercelDeployments: (id: string) =>
    request<VercelDeploymentsResponse>(`/api/projects/${id}/vercel/deployments`),
  // vercelImport links the project's GitHub repo to a Vercel project, so Vercel
  // builds from git instead of from an upload.
  vercelImport: (id: string, name?: string) =>
    post<{ project: string; repo: string }>(
      `/api/projects/${id}/vercel/import`,
      name ? { name } : {},
    ),

  // MCP
  mcpStatus: () =>
    request<{ servers: MCPServerStatus[]; oauth: Record<string, string> }>('/api/mcp/status'),
  // Remote servers authorize against their own OAuth server; the callback
  // returns the browser to /settings. A server that only permits a loopback
  // callback returns manual:true so the UI can paste the callback URL back.
  mcpOAuthStart: (id: string) =>
    post<{ url: string; redirectUri?: string; manual?: boolean }>('/api/mcp/oauth/start', { id }),
  mcpOAuthComplete: (id: string, url: string) =>
    post<{ ok: boolean }>('/api/mcp/oauth/complete', { id, url }),
  mcpOAuthDisconnect: (id: string) => post<void>('/api/mcp/oauth/disconnect', { id }),
  mcpTest: (srv: MCPServer) =>
    post<{ ok: boolean; tools?: { name: string; description: string }[]; error?: string }>(
      '/api/mcp/test',
      srv,
    ),

  // Skills (skillsmp)
  skillSearch: (query: string) =>
    post<{ skills: SkillSearchResult[] }>('/api/skills/search', { query }),
  skillInstall: (skill: SkillSearchResult) =>
    post<{ skills: InstalledSkill[] }>('/api/skills/install', { skill }),
  skillRemove: (id: string) => post<{ skills: InstalledSkill[] }>('/api/skills/remove', { id }),
  skillReadme: (id: string) => request<{ content: string }>(`/api/skills/${id}/readme`),
  skillPreview: (skill: SkillSearchResult) =>
    post<{ content: string }>('/api/skills/preview', { skill }),
  skillToggle: (id: string, enabled: boolean) =>
    post<{ skills: InstalledSkill[] }>('/api/skills/toggle', { id, enabled }),

  // Extensions: JS modules the sidecar loads to extend the agent. An agent can
  // author these itself, which is how v1 grows new capabilities.
  extensions: () =>
    request<{
      extensions: InstalledExtension[];
      errors?: string[];
      /** What the sidecar loaded, including how extensions want tools shown. */
      harness?: { loaded?: LoadedExtension[]; conflicts?: ExtensionConflict[] };
    }>('/api/extensions'),
  extension: (id: string) =>
    request<{
      id: string;
      name: string;
      description: string;
      version: string;
      changelog: string;
      enabled: boolean;
      builtin: boolean;
      source: string;
    }>(`/api/extensions/${encodeURIComponent(id)}`),
  extensionSave: (body: {
    id: string;
    description: string;
    version: string;
    changelog: string;
    source: string;
    enabled: boolean;
    /** Only sent when the form has fields, so an unreadable schema never wipes values. */
    settings?: Record<string, string | boolean | number>;
  }) => post<{ extensions: InstalledExtension[]; error?: string }>('/api/extensions', body),
  /** Settings are configuration, not code: they save without a version bump. */
  extensionSettingsSave: (id: string, settings: Record<string, string | boolean | number>) =>
    post<{ extensions: InstalledExtension[]; error?: string }>('/api/extensions/settings', { id, settings }),
  extensionToggle: (id: string, enabled: boolean) =>
    post<{ extensions: InstalledExtension[] }>('/api/extensions/toggle', { id, enabled }),
  extensionRemove: (id: string) =>
    post<{ extensions: InstalledExtension[] }>('/api/extensions/remove', { id }),
  extensionReload: () => post<{ errors?: string[] }>('/api/extensions/reload', {}),

  // Chat permissions
  permissionRespond: (projectId: string, requestId: string, allow: boolean) =>
    post<void>(`/api/projects/${projectId}/chat/permission`, { requestId, allow }),
};

// How long a chat stream may go completely silent before it is treated as
// dead. The server writes an SSE comment every 15s, so silence this long means
// the connection is gone — not that a tool is slow. Without it a restarted
// server left the page "running" with nothing on screen forever: a half-open
// socket never errors, so the reader simply waited.
const STREAM_IDLE_MS = 45_000;

/**
 * How long the response may stay silent before the turn is handed back to the
 * status poll. A healthy stream delivers its first event in well under a second;
 * a proxy that buffers the body delivers none until the turn is over, which from
 * the client is indistinguishable from a dead connection — so it is detected and
 * reported instead of waiting out STREAM_IDLE_MS.
 */
const STREAM_FIRST_EVENT_MS = 15_000;

/**
 * The response never started: a proxy is holding the body until the turn ends.
 * The run is fine server-side; the caller falls back to polling its status.
 */
export class BufferedStreamError extends Error {
  constructor() {
    super('stream_buffered');
    this.name = 'BufferedStreamError';
  }
}

/**
 * The send was queued instead of streamed.
 *
 * `POST /chat` answers 202 with JSON when the session already has a run: the
 * message goes onto that run's queue and arrives as a follow-up turn on the
 * running stream. Reading that JSON as an SSE body produced no events and then a
 * synthetic `done` — which notified "finished" for a chat that was still
 * working, put the composer back to idle, and left the message pinned to the
 * bottom of the transcript (it is persisted later, when the run drains it).
 */
export class QueuedError extends Error {
  /** The queue entry's id, so the caller can match its pending row. */
  readonly queueId: string;
  constructor(queueId = '') {
    super('chat_queued');
    this.name = 'QueuedError';
    this.queueId = queueId;
  }
}

/** reader.read() with a deadline: resolves to 'idle' when the stream goes quiet. */
async function readWithIdleDeadline(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  ms: number,
  signal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array> | 'idle'> {
  let timer = 0;
  const idle = new Promise<'idle'>((resolve) => {
    timer = window.setTimeout(() => resolve('idle'), ms);
  });
  const onAbort = () => void reader.cancel().catch(() => {});
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([reader.read(), idle]);
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Shared SSE streaming helper: fetches `path` (POST with an optional JSON
 * body, or GET), parses `data:` events and dispatches them to `onEvent`.
 * Resolves when the stream ends (with or without a `done` event); rejects on
 * HTTP/parse-level failures and aborts.
 */
async function streamChatEvents(
  path: string,
  body: unknown,
  onEvent: (ev: ChatEvent) => void,
  signal: AbortSignal,
  get = false,
  idleMs = STREAM_IDLE_MS,
): Promise<void> {
  // The caller's signal owns the request, but the stream also has to be able to
  // end it on its own (see BufferedStreamError), so it aborts through a
  // controller of its own that follows the caller's.
  const inner = new AbortController();
  const onAbort = () => inner.abort();
  if (signal.aborted) inner.abort();
  else signal.addEventListener('abort', onAbort, { once: true });
  try {
    await streamBody(path, body, onEvent, inner, get, idleMs);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export async function streamChatResponse(
  res: Response,
  onEvent: (ev: ChatEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const inner = new AbortController();
  const onAbort = () => inner.abort();
  if (signal.aborted) inner.abort();
  else signal.addEventListener('abort', onAbort, { once: true });
  try {
    await streamBody('', undefined, onEvent, inner, false, STREAM_IDLE_MS, res);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function streamBody(
  path: string,
  body: unknown,
  onEvent: (ev: ChatEvent) => void,
  inner: AbortController,
  get: boolean,
  idleMs: number,
  initialResponse?: Response,
): Promise<void> {
  // Headers can be held back too: race the fetch itself so a proxy that withholds
  // the response until it is complete is detected like a buffered body.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let res: Response;
  if (initialResponse) {
    res = initialResponse;
  } else {
    res = await Promise.race([
    fetch(path, {
      method: get ? 'GET' : 'POST',
      credentials: 'same-origin',
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: inner.signal,
    }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        inner.abort();
        reject(new BufferedStreamError());
      }, STREAM_FIRST_EVENT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  }


  if (res.status === 401) {
    redirectToLogin();
    throw new ApiError('Unauthorized', 401);
  }
  if (res.status === 202) {
    let queueId = '';
    try {
      const info = (await res.json()) as { id?: string };
      queueId = info?.id ?? '';
    } catch {
      // A 202 with no readable body is still a queued send.
    }
    throw new QueuedError(queueId);
  }
  if (!res.ok) {
    throw new ApiError(await parseError(res), res.status);
  }
  if (!res.body) {
    throw new ApiError('Empty response body', res.status);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let gotDone = false;
  // Whether any event has reached this client yet: until one has, the stream is
  // on its first-event deadline rather than the long idle one.
  let sawEvent = false;

  const emit = (raw: string) => {
    const data = raw
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data) return;
    let ev: ChatEvent;
    try {
      ev = JSON.parse(data) as ChatEvent;
    } catch {
      return; // ignore malformed events
    }
    if (ev.type === 'done') gotDone = true;
    sawEvent = true;
    onEvent(ev);
  };

  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array> | 'idle';
    try {
      chunk = await readWithIdleDeadline(reader, sawEvent ? idleMs : STREAM_FIRST_EVENT_MS, inner.signal);
    } catch (e) {
      // A dead/incomplete stream (e.g. the connection dropped mid-run) must
      // not leave a zombie reader that keeps the tab spinning forever.
      if (inner.signal.aborted) throw e;
      return;
    }
    if (chunk === 'idle') {
      // Nothing at all for three heartbeats: the connection is gone, even
      // though the socket never errored. End the stream so the caller reloads
      // the transcript (and re-attaches if the run is still alive) instead of
      // waiting on a reader that will never resolve.
      void reader.cancel().catch(() => {});
      if (!sawEvent) {
        // Never a single event: not a dead connection but a buffered response.
        inner.abort();
        throw new BufferedStreamError();
      }
      break;
    }
    const { done, value } = chunk;
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let match: RegExpMatchArray | null;
    while ((match = buf.match(/\r?\n\r?\n/)) !== null) {
      const idx = match.index ?? 0;
      emit(buf.slice(0, idx));
      buf = buf.slice(idx + match[0].length);
    }
  }
  buf += decoder.decode();
  if (buf.trim()) emit(buf);

  if (!gotDone) onEvent({ type: 'done' });
}

/** One file attached to a chat turn (sent to the backend for the LLM). */
export interface ChatAttachmentInput {
  name: string;
  mime: string;
  kind: 'text' | 'image';
  content: string; // file text, or base64 data for images
}

/** A file the composer stored before the message that will use it exists. */
export interface UploadResult {
  id: string;
  name: string;
  mime: string;
  kind: 'text' | 'image';
  size: number;
}

/**
 * Uploads one attached file ahead of sending, reporting real progress.
 *
 * The composer calls this the moment a file is attached, so a large file is
 * already on the server when the user hits send: the turn request then carries
 * an id instead of megabytes of base64, which is what used to lose a message
 * when the connection dropped mid-upload. XMLHttpRequest (not fetch) is used
 * because only it reports upload progress.
 */
export function uploadAttachment(
  projectId: string,
  sessionId: string,
  input: ChatAttachmentInput,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<UploadResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/projects/${projectId}/uploads?sessionId=${encodeURIComponent(sessionId)}`);
    xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.upload.onprogress = (e) => {
      if (onProgress && e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as UploadResult);
        } catch {
          reject(new Error('the upload response could not be read'));
        }
        return;
      }
      let msg = `upload failed (${xhr.status})`;
      try {
        const parsed = JSON.parse(xhr.responseText) as { error?: string };
        if (parsed.error) msg = parsed.error;
      } catch {
        // A non-JSON body is not worth surfacing verbatim.
      }
      reject(new Error(msg));
    };
    xhr.onerror = () => reject(new Error('upload failed — check the connection'));
    xhr.onabort = () => reject(new Error('upload cancelled'));
    if (signal) {
      if (signal.aborted) {
        xhr.abort();
        return;
      }
      signal.addEventListener('abort', () => xhr.abort(), { once: true });
    }
    xhr.send(JSON.stringify(input));
  });
}

/** Drops uploaded files the user removed from the composer before sending. */
export function deleteUploads(projectId: string, ids: string[]): Promise<unknown> {
  if (ids.length === 0) return Promise.resolve();
  return post<{ ok: boolean }>(`/api/projects/${projectId}/uploads/delete`, { ids });
}

/** URL serving one stored message attachment (images usable as <img> src). */
export function messageAttachmentUrl(projectId: string, messageId: string, idx: number): string {
  return `/api/projects/${projectId}/messages/${messageId}/attachments/${idx}`;
}

/**
 * Streams a chat response as SSE over fetch. `message` is the user text;
 * `model` is an optional per-turn model override; `editMessageId`, when set,
 * edits that existing user message and rewinds the thread to it before
 * re-running. Dispatches parsed events to `onEvent`.
 */
export function streamChat(
  projectId: string,
  sessionId: string,
  message: string,
  opts: {
    model?: string;
    editMessageId?: number;
    providerId?: string;
    attachments?: ChatAttachmentInput[];
    /** Ids of files the composer already uploaded (see uploadAttachment). */
    uploadIds?: string[];
    /** Thinking level for reasoning models ('' = off). */
    thinking?: string;
  } | undefined,
  onEvent: (ev: ChatEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const body: {
    message: string;
    sessionId: string;
    model?: string;
    editMessageId?: number;
    providerId?: string;
    attachments?: ChatAttachmentInput[];
    uploadIds?: string[];
    thinking?: string;
  } = { message, sessionId };
  if (opts?.model && opts.model.trim() !== '') body.model = opts.model;
  if (opts?.editMessageId) body.editMessageId = opts.editMessageId;
  if (opts?.providerId) body.providerId = opts.providerId;
  if (opts?.attachments && opts.attachments.length > 0) body.attachments = opts.attachments;
  if (opts?.uploadIds && opts.uploadIds.length > 0) body.uploadIds = opts.uploadIds;
  if (opts?.thinking) body.thinking = opts.thinking;
  return streamChatEvents(`/api/projects/${projectId}/chat`, body, onEvent, signal);
}

/**
 * Replays the last user turn as the same SSE stream. Dispatches parsed events
 * to `onEvent`.
 */
export function retryChat(
  projectId: string,
  sessionId: string,
  providerId: string,
  model: string,
  onEvent: (ev: ChatEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  // The retry must run on the same provider the turn was sent with: without
  // this the server falls back to the effective single-provider key, so a
  // provider whose key was just replaced would keep being called with the old
  // one.
  //
  // `model` overrides the model stored on the message. A retry is usually a
  // reaction to the error the last attempt produced, so it should run on
  // whatever the user has selected now — switching model and hitting retry has
  // to actually switch. An empty string keeps the stored model, which is what a
  // silent resume wants: it continues the same turn rather than starting a new
  // attempt.
  const query = new URLSearchParams({ sessionId });
  if (providerId) query.set('providerId', providerId);
  if (model) query.set('model', model);
  return streamChatEvents(
    `/api/projects/${projectId}/chat/retry?${query.toString()}`,
    undefined,
    onEvent,
    signal,
  );
}

/**
 * Attaches to a running turn's live stream (GET /chat/watch): the run's
 * events from now on are relayed here until it finishes. Used when returning
 * to a chat mid-generation — the UI behaves exactly as if we had never left.
 */
// The watch endpoint pings every sseHeartbeat (15s), so a normal watch never
// goes quiet this long — a dead socket is recognized after one missed ping
// instead of three, which is what keeps a dropped watch from freezing a chat
// for most of a minute before the status poll steps in.
const WATCH_IDLE_MS = 20_000;

export function watchChat(
  projectId: string,
  sessionId: string,
  onEvent: (ev: ChatEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  return streamChatEvents(
    `/api/projects/${projectId}/chat/watch?sessionId=${encodeURIComponent(sessionId)}`,
    undefined,
    onEvent,
    signal,
    true,
    WATCH_IDLE_MS,
  );
}

// DiagnosticsDump is the project chat debug export (GET /diagnostics) — build
// version, effective provider (key masked), run state, and the session's
// messages. Used to diagnose chats that ended unexpectedly from the UI.
export interface DiagnosticsDump {
  project: { id: string; name: string };
  session: string;
  version: string;
  commit: string;
  provider: {
    id?: string;
    name: string;
    baseURL: string;
    model: string;
    apiKey: string;
  };
  run: {
    running: boolean;
    queued?: { id: string; text: string }[];
    steering?: { id: string; text: string }[];
  };
  messages: {
    id: number;
    role: string;
    content: string;
    toolJson: string;
    model: string;
    usage: string;
    reasoning: string;
    attachments: { name: string; mime: string; kind: string; size: number }[];
  }[];
}
