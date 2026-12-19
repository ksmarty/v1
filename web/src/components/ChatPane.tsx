import {
  Fragment,
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useNavigate } from 'react-router-dom';
import {
  api,
  BufferedStreamError,
  QueuedError,
  deleteUploads,
  messageAttachmentUrl,
  retryChat,
  streamChat,
  streamChatResponse,
  uploadAttachment,
  watchChat,
  THINKING_META_KEY,
  type ChatAttachmentInput,
} from '../api';
import type { ContextUsage, ProviderUsage, ProviderUsageWindow } from '../types';
import {
  UsageRings,
  resetLabel,
  usageColor,
  usageError,
  usageSummary,
  worstWindow,
} from './UsageRings';
import { subscribeAppearance } from '../appearance';
import { lsRemove, lsSet } from '../storage';
import {
  canonicalizeTranscriptItems,
  findAssistantIndexForToolResult,
  formatUsageResetCountdown,
  parseUsageLimitError,
  pickTurnSummaryIndex,
  resultError,
  transcriptSignature,
  type UsageLimitErrorInfo,
} from '../chatUtils';
import { freshThinkingLevel } from '../thinking';
import type {
  ChatAttachmentMeta,
  ChatEvent,
  ChatMessage,
  ChatSession,
  ChatUsage,
  DelegateContentPart,
  DelegateTranscript,
  DelegateTranscriptEntry,
  Memory,
  PermissionMode,
  Provider,
  ProviderModel,
  SavedProvider,
  Todo,
} from '../types';
import { errMsg, diffLines, findCatalogModel, findProviderForModel, getComposerButtonLayout, getDebugHud, getJsonPretty, getThinkingCollapsed, getToolCallsCollapsed, humanizeModelId, modelMatches, normalizeBaseURL, visibleComposerButtons, type ComposerButton } from '../utils';
import { notifyTurnDone, notifyTurnError, notifyAsk } from '../notify';
import { pushActive } from '../push';
import { permissionMeta } from '../permissions';
import { markSessionUnused, markSessionUsed, releaseUnusedSession } from '../sessionCleanup';

// sessionStorageKey is the localStorage key remembering the last-used chat
// session per project, so leaving a project and coming back reopens the same
// thread instead of resetting to the default session.
function sessionStorageKey(projectId: string): string {
  return `v1.session.${projectId}`;
}
import { Button, Dialog, ErrorBox, IconButton, Input, Spinner } from './ui';
import ToolSettings, { type ToolsTab } from './ToolSettings';
import Markdown from './Markdown';
import { highlightFile } from '../markdown';
import ModelPicker from './ModelPicker';
import SessionsModal from './SessionsModal';
import BackgroundTasksModal from './BackgroundTasksModal';

// Lets a deeply nested tool block open a sub-agent's transcript without
// threading a callback through every collapse/block layer.
const DelegateOpenContext = createContext<(conversationId: string) => void>(() => {});
const ImageOpenContext = createContext<(url: string, name: string) => void>(() => {});
const ProviderUsageContext = createContext<ProviderUsage | null>(null);
import TrackBorder, { TRACK_DEFAULTS } from './TrackBorder';
import DiagramDialog from './DiagramDialog';
import Zoomable from './Zoomable';
import { prefetchMermaid } from '../mermaid';
import {
  IconArrowUp,
  IconBookmark,
  IconBookmarkOff,
  IconBrain,
  IconCamera,
  IconCheck,
  IconCheckSquare,
  IconChevronDown,
  IconLayers,
  IconChevronRight,
  IconChevronUp,
  IconCode,
  IconCompress,
  IconCopy,
  IconDownload,
  IconExpand,
  IconFile,
  IconGlobe,
  IconGitBranch,
  IconList,
  IconLock,
  IconMap,
  IconFlask,
  IconModel,
  IconMoveRight,
  IconPaperclip,
  IconPencil,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSend,
  IconSquare,
  IconTerminal,
  IconTrash,
  IconUser,
  IconUsers,
  IconWrench,
  IconX,
} from './icons';
import { useToolDisplay } from '../extensionDisplay';
import type { ExtensionToolDisplay } from '../types';
import { useMediaQuery } from '../hooks/useMediaQuery';
import hljs from 'highlight.js/lib/core';
import json from 'highlight.js/lib/languages/json';

// Registered here (in addition to markdown.ts) so tool argument/result JSON
// gets the same token colors as fenced code blocks.
hljs.registerLanguage('json', json);

type ToolCall = {
  id?: string;
  name: string;
  detail: string;
  display?: unknown;
  attachments?: AttachmentView[];
};

// Autocomplete item for the composer's /, @ and # menus. `insert` is the
// token written into the textarea; `label`/`hint` are display-only.
type Suggestion = { insert: string; label: string; hint?: string };

const CHAT_COMMANDS = [
  { name: '/plan', hint: 'Investigate and plan (read-only, no changes)' },
  { name: '/compact', hint: 'Summarize history to free up context' },
  { name: '/fork', hint: 'Branch this chat into a new session (optional name)' },
  { name: '/clear', hint: 'Clear the chat history' },
  { name: '/model', hint: 'Choose a model' },
  { name: '/preview', hint: 'Restart the preview' },
  { name: '/tools', hint: 'Open tools, skills & permissions' },
  { name: '/stop', hint: 'Stop the current run' },
  { name: '/help', hint: 'Show available commands' },
] as const;

// Thinking level → button colors: escalation from cool to hot. Unknown
// levels fall back to the accent color.
const THINKING_LEVEL_COLORS: Record<string, { text: string; border: string }> = {
  off: { text: 'text-dim', border: 'border-border' },
  on: { text: 'text-accent', border: 'border-accent/60' },
  none: { text: 'text-dim', border: 'border-border' },
  minimal: { text: 'text-emerald-500', border: 'border-emerald-500/50' },
  low: { text: 'text-emerald-500', border: 'border-emerald-500/50' },
  medium: { text: 'text-amber-500', border: 'border-amber-500/50' },
  high: { text: 'text-orange-500', border: 'border-orange-500/50' },
  xhigh: { text: 'text-red-500', border: 'border-red-500/50' },
  max: { text: 'text-red-500', border: 'border-red-500/50' },
};

// Human-readable labels for agent tool names shown in the chat; unknown
// tools (e.g. mcp_*) keep their code name.
const TOOL_LABELS: Record<string, string> = {
  list_files: 'List files',
  search_files: 'Search files',
  read_file: 'Read file',
  write_file: 'Write file',
  edit_file: 'Edit file',
  delete_file: 'Delete file',
  move_file: 'Move file',
  fetch_url: 'Fetch URL',
  run_command: 'Run command',
  run_command_background: 'Run in background',
  restart_preview: 'Restart preview',
  screenshot_app: 'Screenshot app',
  set_todos: 'Update todos',
  remember: 'Remember',
  forget: 'Forget',
  search_memories: 'Search memories',
  set_project_name: 'Set project name',
  set_session_name: 'Set session name',
  ask_user: 'Ask user',
  make_plan: 'Make plan',
  update_plan: 'Update plan',
  verify_project: 'Verify project',
  create_extension: 'Create extension',
  create_skill: 'Create skill',
  delegate: 'Delegate',
  list_extensions: 'List extensions',
  run_container: 'Run container',
  git: 'Git',
};

function toolLabel(name: string, display?: ExtensionToolDisplay): string {
  return TOOL_LABELS[name] ?? display?.title ?? name;
}

// Icons an extension may name, by the lowercased name it declares. A fixed set
// rather than arbitrary markup, so an extension picks an icon but cannot inject
// one; an unknown name falls back to the extension icon.
const EXTENSION_ICONS: Record<string, typeof IconWrench> = {
  'arrow-up': IconArrowUp,
  bookmark: IconBookmark,
  brain: IconBrain,
  camera: IconCamera,
  check: IconCheck,
  'check-square': IconCheckSquare,
  code: IconCode,
  compress: IconCompress,
  download: IconDownload,
  expand: IconExpand,
  extension: IconLayers,
  file: IconFile,
  flask: IconFlask,
  git: IconGitBranch,
  globe: IconGlobe,
  layers: IconLayers,
  list: IconList,
  lock: IconLock,
  map: IconMap,
  model: IconModel,
  paperclip: IconPaperclip,
  pencil: IconPencil,
  plan: IconMap,
  plus: IconPlus,
  refresh: IconRefresh,
  search: IconSearch,
  send: IconSend,
  square: IconSquare,
  terminal: IconTerminal,
  test: IconFlask,
  tool: IconWrench,
  trash: IconTrash,
  user: IconUser,
  wrench: IconWrench,
};

// One icon per agent tool shown in the chat; unknown tools (e.g. mcp_*)
// keep the generic wrench.
const TOOL_ICONS: Record<string, typeof IconWrench> = {
  list_files: IconList,
  search_files: IconSearch,
  read_file: IconFile,
  write_file: IconPencil,
  edit_file: IconCode,
  delete_file: IconTrash,
  move_file: IconMoveRight,
  fetch_url: IconGlobe,
  run_command: IconTerminal,
  run_command_background: IconTerminal,
  git: IconGitBranch,
  restart_preview: IconRefresh,
  screenshot_app: IconCamera,
  set_todos: IconCheckSquare,
  remember: IconBookmark,
  forget: IconBookmarkOff,
  search_memories: IconBrain,
  set_project_name: IconPencil,
  set_session_name: IconPencil,
  ask_user: IconUser,
  make_plan: IconMap,
  update_plan: IconCheckSquare,
  verify_project: IconFlask,
  create_extension: IconLayers,
  create_skill: IconLayers,
  delegate: IconUsers,
  list_extensions: IconList,
  run_container: IconTerminal,
};

// The most recent finished assistant reply or persisted error in a loaded
// message list, if any. Used after load() to notify for runs that finished
// while the app was away (the SSE event was lost, so the notification can
// only be discovered here).
function findLastFinishedAssistant(items: Item[]): { key: string; content: string; error: boolean } | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === 'msg' && it.role === 'assistant' && !it.streaming) {
      return { key: it.key, content: it.content, error: false };
    }
    if (it.kind === 'msg' && it.role === 'error') {
      return { key: it.key, content: it.content, error: true };
    }
  }
  return null;
}

// True when the last user turn already has a finished assistant reply — the
// run completed (typically while the app was away), so there is nothing to
// resume. Tool rows don't count: an aborted run leaves only those.
async function turnCompleted(projectId: string, sessionId: string): Promise<boolean> {
  try {
    const msgs = await api.getMessages(projectId, sessionId);
    let lastUser = -1;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'user') {
        lastUser = i;
        break;
      }
    }
    if (lastUser === -1) return true; // nothing to resume
    for (let i = lastUser + 1; i < msgs.length; i++) {
      // An assistant reply OR a persisted error means the turn ended.
      if (msgs[i].role === 'assistant' || msgs[i].role === 'error') return true;
    }
    return false;
  } catch {
    return false; // can't tell — assume it needs resuming
  }
}

// Formats a duration as "42s" or "1m 23s".
function formatElapsed(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

// Formats a timestamp as a short local time, e.g. "10:42 AM".
function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

// Formats a provider-supplied cost in the user's currency, e.g. "$0.0123"
// or "€0,01". The ISO 4217 currency code is rendered as its symbol when we
// recognize it, otherwise as a code suffix ("12.3 GBP").
function formatCost(value: number, currency: string): string {
  const sym: Record<string, string> = {
    USD: '$', EUR: '€', GBP: '£', JPY: '¥', CAD: 'CA$', AUD: 'A$', INR: '₹',
    CHF: 'CHF ', CNY: '¥', KRW: '₩', SEK: 'kr ', DKK: 'kr ',
  };
  const symOrCode = sym[currency] ?? `${currency} `;
  const locale = currency === 'EUR' ? 'de-DE' : 'en-US';
  const amount = value.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 6 });
  return `${symOrCode}${amount}`;
}

// cachedShare is the share of this turn's prompt the provider served from its
// prompt cache, or null when it reported no cache reads. The stored input
// already includes the cached tokens (both the built-in loop's PromptTokens and
// the harness's summed prompt), so the prompt is the input alone. A zero share
// is not worth the space, so it renders as nothing.
function cachedShare(usage: { input: number; cached?: number }): number | null {
  const cached = usage.cached ?? 0;
  if (cached <= 0) return null;
  const prompt = usage.input;
  if (prompt <= 0) return null;
  return Math.min(100, Math.round((cached / prompt) * 100));
}

// Persisted thinking-metadata cache (localStorage): provider|model → levels
// and off support, so reopening a project skips the /models round trip for
// models already seen. Stale entries are pruned on write.
const THINKING_META_TTL = 24 * 60 * 60 * 1000;

function readThinkingMeta(key: string): { levels: string[]; off: boolean } | null {
  try {
    const raw = localStorage.getItem(THINKING_META_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, { levels: string[]; off: boolean; at: number }>;
    const e = map[key];
    if (!e || Date.now() - e.at > THINKING_META_TTL) return null;
    return { levels: e.levels, off: e.off };
  } catch {
    return null;
  }
}

function writeThinkingMeta(key: string, meta: { levels: string[]; off: boolean }): void {
  try {
    const raw = localStorage.getItem(THINKING_META_KEY);
    const map = raw
      ? (JSON.parse(raw) as Record<string, { levels: string[]; off: boolean; at: number }>)
      : {};
    const now = Date.now();
    map[key] = { ...meta, at: now };
    for (const k of Object.keys(map)) {
      if (now - map[k].at > THINKING_META_TTL) delete map[k];
    }
    lsSet(THINKING_META_KEY, JSON.stringify(map));
  } catch {
    // ignore (private mode etc.)
  }
}

// A ring that fills with the context usage, shifting continuously from green
// to red as the context fills (no track — just the fill arc, like the other
// header icons). On mount the arc sweeps in from empty; value changes
// (e.g. model switches) transition smoothly instead of jumping.
function ContextRing({ ctx }: { ctx: ContextUsage | null }) {
  const used = ctx?.used ?? 0;
  const budget = ctx?.budget ?? 1;
  const pct = Math.min(100, (used / budget) * 100);
  const hue = 120 - (120 * pct) / 100; // 120 (green) → 0 (red)
  const R = 7.5;
  const C = 2 * Math.PI * R;
  // Start empty, then let the CSS transition sweep to the real value.
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const raf = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" className="-rotate-90">
      {/* Faint track so a very low fill still reads as a ring. */}
      <circle cx="9" cy="9" r={R} fill="none" strokeWidth="2.5" className="stroke-border" />
      <circle
        cx="9"
        cy="9"
        r={R}
        fill="none"
        strokeWidth="2.5"
        strokeLinecap="round"
        style={{
          stroke: `hsl(${hue} 70% 50%)`,
          strokeDasharray: C,
          strokeDashoffset: shown ? C * (1 - pct / 100) : C,
          transition: 'stroke-dashoffset 700ms ease-out, stroke 700ms ease',
        }}
      />
    </svg>
  );
}

// A network-level stream failure (dead connection — backgrounded tab, app
// suspended on iOS) surfaces as a bare "Failed to fetch", which tells the
// user nothing. Say what actually happened instead. Auto-reconnect handles
// the usual case; this text is the fallback when it gives up.
function streamErrorMsg(e: unknown): string {
  if (e instanceof TypeError) {
    return 'Connection lost — couldn\'t resume the generation. Reload the page to see where it got to.';
  }
  return errMsg(e);
}

function toolIcon(name: string, display?: ExtensionToolDisplay): typeof IconWrench {
  if (TOOL_ICONS[name]) return TOOL_ICONS[name];
  if (display?.icon) {
    const named = EXTENSION_ICONS[display.icon.trim().toLowerCase()];
    if (named) return named;
  }
  // An extension's own tool reads as an extension rather than as an
  // unclassified tool.
  return display ? IconLayers : IconWrench;
}

// Renders user message text with @file / #skill tags pill-highlighted. Tag
// characters are limited to path-ish ones so trailing punctuation stays out.
// When `valid` is given, only tags that resolve to a real file or enabled
// skill get the pill; the rest render as plain text.
// pillClassName overrides the pill style; the composer echo passes a
// width-neutral variant (negative margins cancel the padding) so the visible
// text keeps the exact metrics of the transparent textarea text above it.
function TaggedText({
  text,
  pillClassName,
  valid,
}: {
  text: string;
  pillClassName?: string;
  valid?: (tag: string) => boolean;
}) {
  const out: ReactNode[] = [];
  const re = /(^|\s)([@#][A-Za-z0-9_\-./]+)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (valid && !valid(m[2])) continue; // unknown file/skill — leave as plain text
    out.push(text.slice(last, m.index), m[1]);
    out.push(
      <span
        key={m.index}
        className={
          pillClassName ?? 'rounded bg-bg/70 px-1 py-px font-mono text-[0.85em] text-accent'
        }
      >
        {m[2]}
      </span>,
    );
    last = m.index + m[0].length;
  }
  out.push(text.slice(last));
  return <>{out}</>;
}

// AttachmentView adds a display URL to the stored metadata: a data URL for
// just-sent images, or the attachment endpoint URL for persisted ones.
type AttachmentView = ChatAttachmentMeta & { url?: string };

/**
 * Who wrote a user-role row.
 *
 * The server stores a marker with every user row — nothing for a message the
 * reader typed, one of the reserved markers for a row the app wrote on their
 * behalf. The right side of the transcript is the reader's own words, so only
 * the markers that mean "they wrote this" belong there; anything unrecognised
 * is the app's, which is what keeps a marker added later from silently landing
 * on their side.
 */
const USER_WRITTEN_MARKERS = new Set(['', 'steer']);
function writtenByUser(marker: string | null | undefined): boolean {
  return USER_WRITTEN_MARKERS.has(marker ?? '');
}

/**
 * The bare name of a marker, whichever shape it arrives in.
 *
 * A persisted row hands `tool` over as JSON, so a marker reads as `steer`; a
 * live event carries the same marker as the raw JSON text the server stores,
 * so it reads as `"steer"`. Comparing those two directly made a steered
 * message unrecognisable while it streamed — it lost its badge and, because an
 * unrecognised marker belongs to the app, was drawn as an agent row until the
 * next reload. One decoding rule on the way in means the shape never decides
 * who wrote a row.
 */
function markerName(raw: string | null | undefined): string {
  const s = (raw ?? '').trim();
  if (!s.startsWith('"')) return s;
  try {
    const v: unknown = JSON.parse(s);
    if (typeof v === 'string') return v;
  } catch {
    // Not JSON after all — the text is the marker.
  }
  return s;
}

type MsgItem = {
  kind: 'msg';
  key: string;
  role: 'user' | 'assistant' | 'error';
  content: string;
  attachments?: AttachmentView[];
  reasoning?: string;
  toolCalls?: ToolCall[];
  toolResults?: ToolCall[];
  /** True for a finished background command's result row (not the user). */
  background?: boolean;
  /**
   * True for a notice the transcript keeps about itself — a compaction. It is
   * a block in the chat, not a banner: a banner is gone the moment the page
   * reloads, and the reader is left wondering why the model forgot things.
   */
  notice?: boolean;
  /** Token usage for the turn this message closed (turn-final messages only). */
  usage?: ChatUsage;
  /** Duration of the turn this message closed, in milliseconds. */
  elapsedMs?: number;
  /** When the message was sent (ms epoch; live items use the send time). */
  sentAt?: number;
  streaming?: boolean;
  /** True when this user row landed via an explicit steer (visual badge). */
  steered?: boolean;
  /**
   * True when the row was injected by a tool on the agent's behalf — the
   * screenshot_app caption is the common case. The user did not write it, so it
   * must not look like their message.
   */
  injected?: boolean;
  reasoningCollapsed?: boolean;
  stale?: boolean;
  editing?: boolean;
  /** Newest persisted message ID that existed when this synthetic row was created. */
  afterId?: number;
};

type ToolItem = {
  kind: 'tool';
  key: string;
  name: string;
  /** The call's own arguments (a path, a command) as tool_start reported them. */
  call?: string;
  /** The result payload, once tool_end lands. */
  detail: string;
  /** A human-readable rendering the tool asked for instead of its JSON result. */
  display?: unknown;
  running: boolean;
  ok?: boolean;
  /** A delegate's child conversation id, once the sidecar links it. */
  delegateId?: string;
  /** Attachments (e.g. a screenshot from screenshot_app) folded into this tool card. */
  attachments?: AttachmentView[];
  afterId?: number;
};

/** The agent's ask_user question(s), shown inline like other harnesses. */
type AskItem = {
  kind: 'ask';
  key: string;
  questions: AskQuestionView[];
  result?: AskResultView;
  failed?: boolean;
  afterId?: number;
};

type Item = MsgItem | ToolItem | AskItem;

/** The API serves tool_json as raw JSON (an object), but older callers pass a
 * string — accept both. */
function asToolJSON(tool: unknown): unknown {
  if (typeof tool === 'string') {
    try {
      return JSON.parse(tool);
    } catch {
      return null;
    }
  }
  return tool ?? null;
}

/** Parses an assistant message's tool_json: {"tool_calls":[{id,function:{name,arguments}}]}. */
function parseToolCalls(tool: unknown): ToolCall[] | null {
  const data = asToolJSON(tool) as {
    tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
  } | null;
  if (!data || !Array.isArray(data.tool_calls)) return null;
  return data.tool_calls.map((c) => ({
    id: typeof c?.id === 'string' && c.id ? c.id : undefined,
    name: c?.function?.name ?? 'tool',
    detail: c?.function?.arguments ?? '',
  }));
}

/** Parses a role "tool" message's tool_json for its tool_call_id. */
function parseToolCallId(tool: unknown): string | undefined {
  const data = asToolJSON(tool) as { tool_call_id?: string } | null;
  return data && typeof data.tool_call_id === 'string' && data.tool_call_id
    ? data.tool_call_id
    : undefined;
}

/** Parses a role "tool" message's tool_json: {"name": "..."}. */
function parseToolName(tool: unknown): string {
  const data = asToolJSON(tool) as { name?: string } | null;
  return data && typeof data.name === 'string' && data.name ? data.name : 'tool';
}

/** Parses a role "tool" message's tool_json for the tool's display payload. */
function parseToolDisplay(tool: unknown): unknown {
  const data = asToolJSON(tool) as { display?: unknown } | null;
  return data?.display ?? undefined;
}

/** True when a message key is a persisted row id (not a live/synthetic key). */
function persisted(key: string): boolean {
  return Number.isFinite(Number(key));
}

const MAX_ATTACHMENTS = 6;

// Images are scaled down in the browser before upload so a large photo or
// screenshot never becomes a huge request. The server scales again (and bounds
// text), so a file the browser cannot decode still works.
const MAX_IMAGE_DIM = 2000;
const IMAGE_QUALITY = 0.85;

// downscaleImageFile draws the file into a canvas capped at MAX_IMAGE_DIM and
// re-encodes it, returning null when the browser cannot decode it (SVG, HEIC,
// …) so the caller can fall back to the original bytes.
async function downscaleImageFile(file: File): Promise<{ content: string; mime: string } | null> {
  try {
    const bitmap = await createImageBitmap(file);
    const longest = Math.max(bitmap.width, bitmap.height);
    const scale = longest > MAX_IMAGE_DIM ? MAX_IMAGE_DIM / longest : 1;
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close?.();
      return null;
    }
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close?.();
    const mime = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
    const dataUrl = canvas.toDataURL(mime, IMAGE_QUALITY);
    return { content: dataUrl.slice(dataUrl.indexOf(',') + 1), mime };
  } catch {
    return null;
  }
}

function readDataUrl(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

function readText(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => resolve(null);
    reader.readAsText(file);
  });
}

// A chip in the composer: the file itself, plus how far its upload has got.
// The upload starts the moment the file is attached, so the send request only
// carries ids — a big file never has to travel inside the turn request, which
// is where a message used to be lost when the connection dropped.
type ComposerAttachment = ChatAttachmentInput & {
  uid: string;
  uploadId?: string;
  /** 0..1 while the bytes are moving; 1 once the server has the file. */
  progress: number;
  uploadError?: string;
};

/** A stable per-chip id (no crypto.randomUUID: the preview runs on http). */
function newAttachmentUID(): string {
  return `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** The wire shape: a chip minus its upload bookkeeping. */
function toAttachmentInput(a: ComposerAttachment): ChatAttachmentInput {
  return { name: a.name, mime: a.mime, kind: a.kind, content: a.content };
}

// readAttachment classifies a picked file: images are scaled and read as base64
// (sent to vision-capable models), everything else is read as text (code,
// config, logs). There is no size limit; the model copy is bounded server-side.
async function readAttachment(file: File): Promise<{ value: ChatAttachmentInput } | { error: string }> {
  if (file.type.startsWith('image/')) {
    const scaled = await downscaleImageFile(file);
    if (scaled) {
      return { value: { name: file.name, mime: scaled.mime, kind: 'image', content: scaled.content } };
    }
    const dataUrl = await readDataUrl(file);
    if (dataUrl === null) return { error: `Could not read ${file.name}.` };
    return {
      value: {
        name: file.name,
        mime: file.type || 'image/png',
        kind: 'image',
        content: dataUrl.slice(dataUrl.indexOf(',') + 1),
      },
    };
  }
  const text = await readText(file);
  if (text === null) return { error: `Could not read ${file.name}.` };
  if (text.includes('\u0000')) {
    return { error: `${file.name} is a binary file — only images and text files can be attached.` };
  }
  return { value: { name: file.name, mime: file.type || 'text/plain', kind: 'text', content: text } };
}

// A finished background command's transcript row:
// "[Background #<id>: <command>] finished (exit 0):\n\n<output>".
function parseBackgroundResult(text: string): {
  command: string;
  status: string;
  ok: boolean;
  output: string;
} {
  const m = /^\[Background #([0-9a-z]+): ([\s\S]*?)\] finished \(([^)]*)\):\s*([\s\S]*)$/.exec(text);
  // An unrecognised row still renders — it just has no command to name.
  if (!m) return { command: 'finished', status: '', ok: true, output: text };
  return { command: m[2], status: m[3], ok: m[3] === 'exit 0', output: m[4] };
}

// A finished background command, collapsed like any other tool call: the row
// carries the command and its exit status, and expanding shows the output. It
// used to render as a full-width amber panel of raw text in the middle of the
// conversation, which read as something the user had said. It keeps the amber
// tint so a background result is still recognisable as one at a glance.
// The transcript cache. A poor connection should show the messages we last saw
// instead of a blank chat, then refresh underneath once the fetch lands. The
// mapped items are what gets cached, so reading it back is a plain setItems.
// An oversized transcript is dropped rather than truncated: showing a partial
// turn would be worse than showing a spinner.
// A cached transcript is a snapshot to paint before the fetch lands, not a
// second copy of the chat. It is deliberately small: a chat whose rows hold big
// tool output used to overflow the browser's storage, and a failed write meant
// every return to that chat opened blank and then filled in — the flicker this
// cache exists to prevent. Keeping the newest rows that fit always leaves
// something to paint.
// iOS counts localStorage against a ~5MB quota in UTF-16 units (2.5M
// characters), and the providers catalog plus these caches share it — so the
// totals are char budgets, well under what the quota can hold.
const CHAT_CACHE_MAX = 200_000;
// Everything cached together has to fit in the origin's storage quota, which is
// shared with the rest of the app. The oldest chats are dropped first.
const CHAT_CACHE_TOTAL = 1_000_000;
const CHAT_CACHE_MIN_ROWS = 6;

// How many messages one history page holds. A chat opens with the newest page
// only; scrolling up pulls the previous one in, so the reply the reader came
// back for never waits behind a long transcript.
const CHAT_PAGE = 40;

// How often buffered stream tokens are applied, in milliseconds. Fast enough to
// read as live text, slow enough that a reasoning burst cannot starve the
// composer of frames.
const STREAM_FLUSH_MS = 70;

function chatCacheKey(projectId: string, sessionId: string): string {
  return `v1-chat-cache:${projectId}:${sessionId}`;
}

/**
 * What a cached transcript knows about itself. `newest` is the id of its last
 * persisted message and `complete` says every older page was pulled in too —
 * together they let a finished chat open without touching the network at all,
 * which is also what keeps the minimap showing the whole thread.
 */
type CachedChat = { items: Item[]; newest: number; complete: boolean };

function canonicalize(items: Item[]): Item[] {
  return canonicalizeTranscriptItems(items);
}

// Live-key shape: u/s/t/e/i/n plus a counter (see handleEvent).
function isLiveKey(it: Item): boolean {
  return !/^\d+$/.test(String(it.key));
}

// Folds an agent-injected screenshot row onto the preceding screenshot_app tool
// call in `list` so the screenshot lives inside the tool card (and inside the
// turn's CollapsedToolsGroup) instead of rendering a separate "From the agent"
// bubble outside the tools.
function foldScreenshotIntoItems(list: Item[], attachments: AttachmentView[] | undefined): boolean {
  if (!attachments || attachments.length === 0) return false;
  for (let i = list.length - 1; i >= 0; i--) {
    const it = list[i];
    if (it.kind === 'tool') {
      if (it.name === 'screenshot_app' && !(it.attachments && it.attachments.length > 0)) {
        list[i] = { ...it, running: false, ok: true, attachments };
        return true;
      }
      continue;
    }
    if (it.kind === 'msg' && it.role === 'assistant' && !it.notice) {
      const calls = [...(it.toolCalls ?? [])];
      let attached = false;
      for (let j = calls.length - 1; j >= 0; j--) {
        if (
          calls[j].name === 'screenshot_app' &&
          !(calls[j].attachments && calls[j].attachments!.length > 0)
        ) {
          calls[j] = { ...calls[j], attachments };
          attached = true;
          break;
        }
      }
      if (!attached) {
        calls.push({ name: 'screenshot_app', detail: '{}', attachments });
      }
      list[i] = { ...it, toolCalls: calls };
      return true;
    }
    if (it.kind === 'msg' && it.role === 'user' && !it.background && !it.injected) {
      break;
    }
  }
  return false;
}

// normalizeCached brings a cached snapshot back into the canonical shape —
// this is the retroactive fix for every chat whose snapshot was written by an
// older build: (1) rows are re-sorted by store id, so a snapshot saved with
// merged-out-of-order rows reads back in message order; (2) synthetic rows the
// snapshot kept (a steered row, a tool card, a drifted text tail) are dropped
// when the persisted copy of the same message is right there in the snapshot;
// (3) a tool card that was mid-run when the snapshot was taken shows as a
// failed chip instead of spinning forever — the run it belonged to is over by
// the time the cache is read back, and a live tool_end still updates it by
// key when a run does resume.
function normalizeCached(items: Item[]): Item[] {
  let lastPersisted = 0;
  const anchored = items.map((it) => {
    const n = Number(it.key);
    if (Number.isFinite(n) && n > 0) {
      if (n > lastPersisted) lastPersisted = n;
      return it;
    }
    const afterId =
      typeof it.afterId === 'number' && Number.isFinite(it.afterId) && it.afterId >= 0
        ? it.afterId
        : lastPersisted;
    return it.afterId === afterId ? it : { ...it, afterId };
  });
  const persistedItems = anchored.filter((it) => !isLiveKey(it));
  // Cached snapshots are read back for a settled transcript before the client
  // attaches to any active stream. Transient synthetic tool/ask rows (`tN`,
  // `aN`) in a snapshot must not be resurrected: when a turn spanned more than
  // CHAT_PAGE (20) SQLite rows, an older synthetic `tN` row whose persisted
  // message was on an earlier page would otherwise survive at the tail
  // (`afterId = lastPersisted`) after the turn's final summary and pull that
  // summary inside `CollapsedToolsGroup`.
  const filtered = anchored.filter((it) => {
    if (!isLiveKey(it)) return true;
    if (it.kind === 'tool' || it.kind === 'ask') return false;
    if (it.kind !== 'msg') return true;
    const afterId = it.afterId ?? 0;
    const persistedAfter = persistedItems.filter((p) => Number(p.key) > afterId);
    if (it.role === 'assistant') {
      const text = it.content.trim();
      if (!text || lastPersisted > afterId) return false;
      return !persistedAfter.some(
        (p) =>
          p.kind === 'msg' &&
          p.role === 'assistant' &&
          Boolean(p.content.trim()) &&
          (p.content.trim().startsWith(text) ||
            (text.length >= 64 && p.content.trim().includes(text))),
      );
    }
    if (it.role === 'user') {
      return !persistedAfter.some(
        (p) => p.kind === 'msg' && p.role === 'user' && p.content === it.content,
      );
    }
    return true;
  });
  const sorted = canonicalize(filtered);
  const out: Item[] = [];
  for (const it of sorted) {
    if (it.kind === 'msg' && it.role === 'user' && it.injected) {
      if (!foldScreenshotIntoItems(out, it.attachments) && it.attachments?.length) {
        out.push({
          kind: 'msg',
          key: it.key,
          role: 'assistant',
          content: '',
          sentAt: it.sentAt,
          toolCalls: [{ name: 'screenshot_app', detail: '{}', attachments: it.attachments }],
        });
      }
      continue;
    }
    out.push(it);
  }
  return out;
}

function readChatCache(projectId: string, sessionId: string): CachedChat | null {
  try {
    const raw = localStorage.getItem(chatCacheKey(projectId, sessionId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      items?: Item[];
      newest?: number;
      complete?: boolean;
      schema?: number;
    };
    if (!Array.isArray(parsed.items) || parsed.items.length === 0) return null;
    const items = normalizeCached(parsed.items);
    if (items.length === 0) return null;
    // The newest id is recomputed from the normalized rows: a snapshot whose
    // last row was a synthetic (dropped) one still reports its real newest.
    let newest = 0;
    for (const it of items) {
      const n = Number(it.key);
      if (Number.isFinite(n) && n > 0 && it.kind === 'msg') newest = Math.max(newest, n);
    }
    // Snapshots written before schema 2 could carry a multi-page gap or stale
    // synthetic tail rows while marked `complete: true`; render their normalized
    // items immediately, then let `load()` + `backfill()` refresh from SQLite.
    const complete = parsed.schema === 2 && parsed.complete === true;
    return { items, newest: newest > 0 ? newest : (parsed.newest ?? 0), complete };
  } catch {
    return null;
  }
}

// A row the agent put in the transcript on its own behalf — the screenshot_app
// caption is the usual one. It arrives as a user row (the model has to see it
// as one) but the user never wrote it, so it is tinted and labelled instead of
// pretending to be a message from them.
function AgentInjectedRow({
  text,
  attachments,
  sentAt,
  onImageClick,
  onFileClick,
}: {
  text: string;
  attachments?: AttachmentView[];
  sentAt?: number;
  onImageClick: (url: string, name: string) => void;
  onFileClick: (url: string, name: string) => void;
}) {
  return (
    <div className="mr-auto flex w-full max-w-[85%] flex-col gap-1">
      <span className="inline-flex items-center gap-1 text-[10px] font-medium uppercase tracking-wide text-sky-300/80">
        <IconCamera className="h-3 w-3" />
        From the agent
      </span>
      <div className="w-full rounded-xl border border-sky-300/25 bg-sky-300/5 px-3.5 py-2 text-sm text-subtle">
        {text.trim() !== '' && <div className="whitespace-pre-wrap break-words">{text}</div>}
        {attachments && attachments.length > 0 && (
          <div className="mt-1.5 flex flex-wrap items-start gap-1.5">
            {attachments.map((a, i) =>
              a.kind === 'image' && a.url ? (
                <button
                  key={i}
                  type="button"
                  onClick={() => onImageClick(a.url as string, a.name)}
                  title={`View ${a.name}`}
                  // The screenshot is the point of this row, so it fills the
                  // bubble instead of sitting in a 112px square crop and keeps
                  // its aspect ratio (no forced square, no letterbox). The
                  // bubble's own border wraps it — a second border here read as
                  // a double frame around every shot.
                  className="block max-w-full overflow-hidden rounded-lg transition-opacity hover:opacity-80"
                >
                  <img
                    src={a.url}
                    alt={a.name}
                    loading="lazy"
                    className="block h-auto max-h-[70vh] w-auto max-w-full object-contain"
                  />
                </button>
              ) : (
                <button
                  key={i}
                  type="button"
                  onClick={() => a.url && onFileClick(a.url, a.name)}
                  disabled={!a.url}
                  title={a.url ? `View ${a.name}` : a.name}
                  className="flex items-center gap-1 rounded-md bg-surface px-1.5 py-0.5 text-[10px] text-dim transition-colors enabled:hover:text-text disabled:cursor-default"
                >
                  <IconPaperclip className="h-3 w-3 shrink-0 text-faint" />
                  <span className="max-w-[140px] truncate">{a.name}</span>
                </button>
              ),
            )}
          </div>
        )}
      </div>
      {sentAt && <div className="pr-1 text-[10px] text-faint">{formatTime(sentAt)}</div>}
    </div>
  );
}

/** The partial reply an error row follows, if any — a mid-turn failure keeps it. */
function partialBefore(items: Item[], i: number): boolean {
  const prev = i > 0 ? items[i - 1] : undefined;
  return prev?.kind === 'msg' && prev.role === 'assistant' && !!prev.content?.trim();
}

/**
 * The message a failure should offer to send again: the last thing the reader
 * actually wrote, not the error text. An error row used to re-send its own
 * message — so a rejected turn handed the provider back its own complaint.
 */
function lastUserTextBefore(items: Item[], i: number): string {
  for (let j = i - 1; j >= 0; j--) {
    const it = items[j];
    if (it.kind === 'msg' && it.role === 'user' && it.content.trim()) return it.content;
  }
  return '';
}

/**
 * A placeholder that only appears once a wait has actually been felt. A cached
 * transcript is on screen a few milliseconds after the first render, and showing
 * a skeleton for those few frames reads as the app flashing rather than loading.
 * Flips back the moment `on` goes false, so the next wait starts clean.
 */
function useDelayedTrue(on: boolean, delay = 400): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!on) {
      setShown(false);
      return;
    }
    const t = window.setTimeout(() => setShown(true), delay);
    return () => window.clearTimeout(t);
  }, [on, delay]);
  return on && shown;
}

/** Newest persisted message id in a mapped transcript (0 when none). */
function newestId(items: Item[]): number {
  return items.reduce((max, it) => (it.kind === 'msg' ? Math.max(max, Number(it.key) || 0) : max), 0);
}

function writeChatCache(
  projectId: string,
  sessionId: string,
  items: Item[],
  complete = false,
): void {
  // Never persist transient synthetic tool/ask rows (`tN`, `aN`) into the
  // durable localStorage cache; normalized rows are always in canonical order.
  const cleanItems = normalizeCached(items);
  // A cached row must never look like it is still streaming: the run it
  // belonged to is over by the time this is read back.
  const serialise = (rows: Item[], done = complete): string =>
    JSON.stringify({
      schema: 2,
      items: rows.map((it) => ('streaming' in it && it.streaming ? { ...it, streaming: false } : it)),
      newest: newestId(cleanItems),
      complete: done,
      writtenAt: Date.now(),
    });
  try {
    const key = chatCacheKey(projectId, sessionId);
    // A pasted or uploaded file rides in its row as a data: URL, which can be
    // megabytes on its own. Drop just those URLs first: the chip keeps its name
    // and size, and a persisted row comes back from the server with a URL of
    // its own.
    let rows = cleanItems;
    let raw = serialise(rows);
    if (raw.length > CHAT_CACHE_MAX) {
      rows = cleanItems.map(dropInlineAttachmentUrls);
      raw = serialise(rows);
    }
    // Still too big: keep the newest rows that fit. What is dropped is old
    // history the fetch pulls back in; what is kept is what the reader sees
    // first. A snapshot is never abandoned for being large — that is what made
    // a long chat open blank.
    while (raw.length > CHAT_CACHE_MAX && rows.length > CHAT_CACHE_MIN_ROWS) {
      rows = rows.slice(Math.ceil((rows.length - CHAT_CACHE_MIN_ROWS) / 2));
      raw = serialise(rows);
    }
    if (raw.length > CHAT_CACHE_MAX) {
      // One row can be bigger than the whole budget (a huge tool result). Keep
      // its identity and let the fetch fill in the body.
      const last = rows[rows.length - 1];
      rows = last ? [{ ...last, content: '' } as Item] : [];
      raw = serialise(rows);
      if (raw.length > CHAT_CACHE_MAX) return;
    }
    // A trimmed snapshot is not the whole chat. Saying it is would make the next
    // open trust it and never fetch the rest — the transcript then showed only
    // its newest turn, with nothing to scroll back through.
    lsSet(key, serialise(rows, complete && rows.length === items.length));
    pruneChatCaches(key);
  } catch {
    // Full or unavailable storage: the cache is an optimisation, never a
    // requirement.
  }
}

/**
 * Drop the oldest chat snapshots until every cached transcript together fits
 * the budget. Without this, one big chat could fill the origin's storage and
 * every other chat silently lost its cache — which is what made chats open
 * blank after a while.
 */
function pruneChatCaches(keep: string): void {
  try {
    const entries: { key: string; at: number; size: number }[] = [];
    let total = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith('v1-chat-cache:')) continue;
      const raw = localStorage.getItem(key) ?? '';
      total += raw.length;
      let at = 0;
      try {
        at = (JSON.parse(raw) as { writtenAt?: number }).writtenAt ?? 0;
      } catch {
        at = 0;
      }
      entries.push({ key, at, size: raw.length });
    }
    if (total <= CHAT_CACHE_TOTAL) return;
    entries.sort((a, b) => a.at - b.at);
    for (const e of entries) {
      if (total <= CHAT_CACHE_TOTAL) return;
      if (e.key === keep) continue;
      lsRemove(e.key);
      total -= e.size;
    }
  } catch {
    // Storage unavailable: nothing to prune.
  }
}

/** Strip `data:` attachment URLs so an oversized file cannot evict a chat's cache. */
function dropInlineAttachmentUrls(it: Item): Item {
  if (it.kind !== 'msg' || !it.attachments || it.attachments.length === 0) return it;
  if (!it.attachments.some((a) => a.url?.startsWith('data:'))) return it;
  return {
    ...it,
    attachments: it.attachments.map((a) => (a.url?.startsWith('data:') ? { ...a, url: undefined } : a)),
  };
}

/**
 * A block the transcript keeps about itself — a compaction, so far.
 *
 * It used to be announced in the status line under the composer, which meant
 * the reader could not see it after a reload and, worse, could not see it at
 * all while the announcement was still on screen: the chat above the fold said
 * nothing about why the model had stopped remembering. A row is part of the
 * conversation's history, so it is where it happened and it stays.
 */
function NoticeBlock({ text }: { text: string }) {
  return (
    <div className="mr-auto flex w-full max-w-[85%] items-start gap-2 rounded-md border border-border/70 bg-surface/40 px-2.5 py-1.5 text-[11px] leading-relaxed text-dim">
      <IconCompress className="mt-0.5 h-3.5 w-3.5 shrink-0 text-faint" />
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{text}</span>
    </div>
  );
}

function BackgroundResultRow({ text, onOpen }: { text: string; onOpen: (t: string) => void }) {
  const [open, setOpen] = useState(false);
  const bg = parseBackgroundResult(text);
  return (
    <div className="rounded-md border border-amber-300/25 bg-amber-300/5 text-[10px]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-[26px] w-full items-center gap-1.5 px-2 py-1 text-left text-dim transition-colors hover:bg-amber-300/10 hover:text-text"
      >
        {open ? (
          <IconChevronDown className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <IconChevronRight className="h-3.5 w-3.5 shrink-0" />
        )}
        <IconTerminal className="h-3 w-3 shrink-0 text-amber-300/70" />
        <span className="shrink-0 font-mono text-amber-200/90">Background</span>
        <span className="min-w-0 flex-1 truncate font-mono text-amber-100/60">{bg.command}</span>
        {bg.ok ? (
          <IconCheck className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
        ) : (
          <IconX className="h-3.5 w-3.5 shrink-0 text-red-500" />
        )}
      </button>
      {open && (
        <div className="border-t border-amber-300/20 px-3 py-2">
          <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-amber-100/90">
            {bg.output}
          </pre>
          <button
            type="button"
            onClick={() => onOpen(text)}
            className="mt-1.5 text-[10px] uppercase tracking-wide text-dim transition-colors hover:text-text"
          >
            Open full output
          </button>
        </div>
      )}
    </div>
  );
}

function ToolRow({ item }: { item: ToolItem }) {
  const [open, setOpen] = useState(false);
  const display = useToolDisplay(item.name);
  const Icon = toolIcon(item.name, display);
  const openDelegate = useContext(DelegateOpenContext);
  // A running delegate is the same clickable card as its finished form, so a
  // click opens the live child session once its id is known.
  if (item.name === 'delegate') {
    return (
      <DelegateCard
        task={delegateTask(item.call ?? item.detail)}
        running={item.running}
        ok={item.ok}
        onOpen={item.delegateId ? () => openDelegate(item.delegateId as string) : undefined}
      />
    );
  }
  return (
    <div className="rounded-md border border-border/80 bg-surface/50 text-[10px]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-[26px] w-full items-center gap-1.5 px-2 py-1 text-left text-dim transition-colors hover:text-text"
      >
        {open ? (
          <IconChevronDown className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <IconChevronRight className="h-3.5 w-3.5 shrink-0" />
        )}
        <Icon className="h-3 w-3 shrink-0 text-faint" />
        <span className="shrink-0 font-mono text-text">{toolLabel(item.name, display)}</span>
        {(item.call ?? item.detail) && (
          <span className="min-w-0 flex-1 truncate text-faint">
            {chipLabel(item.call ?? item.detail, display)}
          </span>
        )}
        {item.running ? (
          <Spinner className="h-3.5 w-3.5 shrink-0" />
        ) : item.ok ? (
          <IconCheck className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
        ) : (
          <IconX className="h-3.5 w-3.5 shrink-0 text-red-500" />
        )}
      </button>
      {open && (item.call ?? item.detail) && <ToolBody detail={item.call ?? item.detail} />}
    </div>
  );
}

// Pins a scroll container to its bottom while its content grows — but only
// while the user is already at (or near) the bottom. Scrolling up releases
// the pin; returning to the bottom re-pins it.
function StickToBottom({
  children,
  className,
  initialStuck = false,
}: {
  children: ReactNode;
  className?: string;
  /** Start pinned (streaming content); otherwise the view starts at the top. */
  initialStuck?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [stuck, setStuck] = useState(initialStuck);
  useEffect(() => {
    const el = ref.current;
    if (el && stuck) el.scrollTop = el.scrollHeight;
  });
  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    setStuck(el.scrollHeight - el.scrollTop - el.clientHeight < 8);
  };
  return (
    <div ref={ref} onScroll={onScroll} className={className}>
      {children}
    </div>
  );
}

function ReasoningBlock({ text, autoOpen, skipAutoCollapse = false }: { text: string; autoOpen: boolean; skipAutoCollapse?: boolean }) {
  // When the "collapse thinking by default" setting is on, blocks start
  // closed — even while streaming — until the user opens one. Otherwise a
  // block auto-collapses as soon as ANY block appears after it (another
  // thinking block, the final text, or a tool call).
  const collapseDefault = getThinkingCollapsed();
  const [open, setOpen] = useState(autoOpen && !collapseDefault && !skipAutoCollapse);
  useEffect(() => {
    setOpen(autoOpen && !collapseDefault && !skipAutoCollapse);
  }, [autoOpen, collapseDefault, skipAutoCollapse]);
  return (
    <div className="rounded-md border border-accent/25 bg-surface/50 text-[10px]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-[26px] w-full items-center gap-1.5 px-2 py-1 text-left text-dim transition-colors hover:text-text"
      >
        {open ? (
          <IconChevronDown className="h-3 w-3 shrink-0" />
        ) : (
          <IconChevronRight className="h-3 w-3 shrink-0" />
        )}
        <IconBrain className="h-3 w-3 shrink-0 text-accent" />
        <span className="font-mono text-text">Thinking</span>
      </button>
      {open && (
        <StickToBottom
          initialStuck={autoOpen}
          className="max-h-64 overflow-auto whitespace-pre-wrap break-words border-t border-accent/20 px-3 py-2 font-mono text-[11px] leading-relaxed text-subtle"
        >
          {text}
        </StickToBottom>
      )}
    </div>
  );
}

// Splits an edit's old/new strings into shared context lines and the changed
// middle section, for the chat's edit diff view. (Shared: web/src/utils.ts)
function parseEditDiff(detail: string) {
  try {
    const a = JSON.parse(detail) as { path?: string; old_string?: string; new_string?: string };
    if (typeof a.old_string !== 'string' || typeof a.new_string !== 'string') return null;
    return { path: a.path ?? '', ...diffLines(a.old_string, a.new_string) };
  } catch {
    return null;
  }
}

function DiffContext({ lines, side }: { lines: string[]; side: 'before' | 'after' }) {
  // Keep the 2 context lines closest to the change, with a fold marker.
  const truncated = lines.length > 2;
  const shown = side === 'before' ? lines.slice(-2) : lines.slice(0, 2);
  return (
    <>
      {side === 'before' && truncated && <div className="text-faint">⋮</div>}
      {shown.map((l, i) => (
        <div key={i} className="whitespace-pre-wrap break-words text-faint">
          {'  '}
          {l}
        </div>
      ))}
      {side === 'after' && truncated && <div className="text-faint">⋮</div>}
    </>
  );
}

// True when a tool detail carries information: raw "{}" or argument objects
// with only empty values are noise (e.g. list_files called with no path).
function meaningfulDetail(detail: string): boolean {
  const t = detail.trim();
  if (!t || t === '{}') return false;
  try {
    const a = JSON.parse(t) as unknown;
    if (a && typeof a === 'object' && !Array.isArray(a)) {
      return Object.values(a as Record<string, unknown>).some(
        (x) => x !== '' && x !== undefined && x !== null,
      );
    }
    return true;
  } catch {
    return true;
  }
}

// A pure success ack ({"ok":true,...} with no payload) is noise: the call
// chip already tells the story, and rendering the envelope as JSON under a
// nice preview is exactly the "split screen" the user sees. Failures and
// output-bearing results (read_file, run_command, search, …) are kept.
function isNoiseResult(detail: string): boolean {
  try {
    const d = JSON.parse(detail) as Record<string, unknown> | null;
    return (
      d !== null &&
      typeof d === 'object' &&
      d.ok === true &&
      !('error' in d) &&
      !('content' in d) &&
      !('output' in d) &&
      !('results' in d)
    );
  } catch {
    return false;
  }
}

// The label shown on a plain tool chip: the meaningful arg (command, path)
// rather than the raw JSON arguments.
function chipLabel(detail: string, display?: ExtensionToolDisplay): string {
  try {
    const a = JSON.parse(detail) as Record<string, unknown>;
    // An extension can name the argument that identifies a call, so its chip
    // reads as what the tool did rather than as the tool's name.
    if (display?.summary) {
      const filled = display.summary
        .replace(/\{(\w+)\}/g, (_, key: string) => {
          const v = a[key];
          if (v === undefined || v === null) return '';
          return typeof v === 'string' ? v : JSON.stringify(v);
        })
        .trim();
      if (filled) return filled;
    }
    const v = a.command ?? a.path ?? a.query ?? a.url;
    if (typeof v === 'string') return v;
    // ask_user: the question is the whole story (the row is normally replaced
    // by the inline question block, but the live label should still read well).
    if (typeof a.question === 'string' && a.question.trim()) return a.question;
    if (Array.isArray(a.todos)) {
      return `${a.todos.length} todo${a.todos.length === 1 ? '' : 's'}`;
    }
    // remember: show the remembered text (truncated) instead of the JSON.
    if (typeof a.content === 'string' && a.content.trim()) return a.content;
    // set_project_name / set_session_name: the new name is the whole story.
    if (typeof a.name === 'string' && a.name.trim()) return a.name;
    // make_plan / update_plan: the plan's first line is its heading, which is
    // a far better summary than the escaped markdown.
    if (typeof a.plan === 'string' && a.plan.trim()) {
      const first = a.plan.trim().split('\n')[0].replace(/^#+\s*/, '');
      if (first) return first;
    }
    // create_extension / create_skill: the id names the thing being created.
    // Keyed off `source` (extension) or `version` (skill), so no other tool's
    // id leaks here.
    if (typeof a.id === 'string' && a.id && (typeof a.source === 'string' || typeof a.version === 'string')) return a.id;
    return meaningfulDetail(detail) ? detail : '';
  } catch {
    return meaningfulDetail(detail) ? detail : '';
  }
}

/** A tool's display payload (ChatEvent.display / tool_json.display): the
 *  human-readable result a tool asked the chat to show instead of its
 *  model-visible JSON. Shapes the renderer doesn't know fall back to JSON. */
function DisplayBlock({ display }: { display: unknown }) {
  const d = display as
    | {
        kind?: string;
        answers?: unknown;
        files?: unknown;
        count?: unknown;
        truncated?: unknown;
        text?: unknown;
        label?: unknown;
        version?: unknown;
        changelog?: unknown;
        diff?: unknown;
        globalNote?: unknown;
      }
    | null;
  if (d?.kind === 'answers') {
    const answers = normalizeAnswers(d.answers);
    const globalNote = str(d.globalNote).trim() || undefined;
    if (answers.length > 0) return <AskResultBlock result={{ answers, globalNote }} />;
  }
  if (d?.kind === 'files') {
    const files = (Array.isArray(d.files) ? d.files : []).filter((f): f is string => typeof f === 'string');
    const count = typeof d.count === 'number' ? d.count : files.length;
    return (
      <div className="rounded-md border border-border/80 bg-surface/50 text-[10px]">
        <div className="flex min-h-[26px] items-center gap-1.5 px-2 py-1 text-dim">
          <span className="text-text">
            {count} {count === 1 ? 'entry' : 'entries'}
          </span>
          {d.truncated === true && <span className="text-faint">· truncated</span>}
        </div>
        {files.length > 0 && (
          <div className="max-h-60 overflow-auto border-t border-border/80 px-3 py-2 font-mono text-[11px] leading-relaxed text-subtle">
            {files.map((f, i) => (
              <div key={i} className="whitespace-pre-wrap break-words">
                {f}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }
  if (d?.kind === 'text') {
    const text = typeof d.text === 'string' ? d.text : '';
    const label = typeof d.label === 'string' ? d.label : '';
    return (
      <div className="rounded-md border border-border/80 bg-surface/50 text-[10px]">
        {label && (
          <div className="flex min-h-[26px] items-center gap-1.5 border-b border-border/80 px-2 py-1 font-mono text-dim">
            <span className="min-w-0 truncate text-text">{label}</span>
          </div>
        )}
        <div className="max-h-80 overflow-auto whitespace-pre-wrap break-words px-3 py-2 text-[11px] leading-relaxed text-subtle">
          {text}
        </div>
        {d.truncated === true && (
          <div className="border-t border-border/80 px-2 py-1 text-faint">…truncated for display</div>
        )}
      </div>
    );
  }
  if (d?.kind === 'extension' || d?.kind === 'skill') {
    const version = typeof d.version === 'string' ? d.version : '';
    const changelog = typeof d.changelog === 'string' ? d.changelog : '';
    const diff = typeof d.diff === 'string' ? d.diff : '';
    return (
      <div className="rounded-md border border-border/80 bg-surface/50 text-[10px]">
        <div className="flex min-h-[26px] flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-border/80 px-2 py-1">
          <span className="font-mono text-text">{version ? `v${version}` : d.kind}</span>
          {changelog && <span className="min-w-0 flex-1 truncate text-dim">{changelog}</span>}
        </div>
        {diff && (
          <div className="max-h-60 overflow-auto whitespace-pre-wrap break-words px-3 py-2 font-mono text-[11px] leading-relaxed">
            {diff.split('\n').map((line, i) => (
              <div
                key={i}
                className={
                  line.startsWith('+ ')
                    ? 'text-emerald-400'
                    : line.startsWith('- ')
                      ? 'text-red-400'
                      : 'text-faint'
                }
              >
                {line}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }
  return <ToolBody detail={JSON.stringify(display)} />;
}

function ScreenshotToolPreview({
  attachments,
  onImageClick,
}: {
  attachments: AttachmentView[];
  onImageClick: (url: string, name: string) => void;
}) {
  const images = attachments.filter((a) => a.kind === 'image' && a.url);
  if (images.length === 0) return null;
  return (
    <div className="flex flex-wrap items-start gap-2 border-t border-border/80 p-2">
      {images.map((a, i) => (
        <button
          key={i}
          type="button"
          onClick={() => onImageClick(a.url as string, a.name)}
          title={`View ${a.name}`}
          className="block max-w-full overflow-hidden rounded-md transition-opacity hover:opacity-85"
        >
          <img
            src={a.url}
            alt={a.name}
            loading="lazy"
            className="block h-auto max-h-80 w-auto max-w-full object-contain"
          />
        </button>
      ))}
    </div>
  );
}

function ToolChip({
  name,
  detail,
  result,
  attachments,
}: {
  name: string;
  detail: string;
  result?: ToolCall;
  attachments?: AttachmentView[];
}) {
  const [open, setOpen] = useState(false);
  const display = useToolDisplay(name);
  const Icon = toolIcon(name, display);
  const openDelegate = useContext(DelegateOpenContext);
  const openImage = useContext(ImageOpenContext);
  const screenshots = useMemo(
    () =>
      (attachments?.length ? attachments : result?.attachments)?.filter(
        (a) => a.kind === 'image' && Boolean(a.url),
      ) ?? [],
    [attachments, result?.attachments],
  );
  // A sub-agent result carries the child conversation id as a trailing marker;
  // hide it from the text and offer the full transcript instead.
  const sub = name === 'delegate' && result ? subagentId(result.detail) : null;
  const diff = name === 'edit_file' ? parseEditDiff(detail) : null;
  const resultErr = result ? resultError(result.detail) : null;
  // write_file expands to just the file content — the path is already in the
  // header, and the JSON envelope around the content is noise. The path is
  // kept so the content can be syntax-highlighted for its language.
  const write = useMemo(() => {
    if (name !== 'write_file') return null;
    try {
      const a = JSON.parse(detail) as { content?: unknown; path?: unknown };
      if (typeof a.content !== 'string') return null;
      return { content: a.content, path: typeof a.path === 'string' ? a.path : '' };
    } catch {
      return null;
    }
  }, [name, detail]);
  const writeContent = write?.content ?? null;
  const writeHtml = useMemo(
    () => (write ? highlightFile(write.content, write.path) : null),
    [write],
  );
  // A delegate call is one clickable card that opens the child's transcript —
  // it never expands inline, so a click always opens the session window.
  if (name === 'delegate') {
    return (
      <DelegateCard
        task={delegateTask(detail)}
        answer={sub ? sub.text : undefined}
        running={!result}
        ok={result ? resultError(result.detail) === null : undefined}
        onOpen={sub?.id ? () => openDelegate(sub.id as string) : undefined}
      />
    );
  }
  const label = diff ? diff.path : chipLabel(detail, display);
  // set_todos / remember / write_file / screenshot_app expand to a readable
  // preview instead of a raw JSON envelope.
  const preview =
    name === 'screenshot_app' && screenshots.length > 0 ? (
      <ScreenshotToolPreview attachments={screenshots} onImageClick={openImage} />
    ) : name === 'set_todos' ? (
      <TodoListBlock detail={detail} />
    ) : name === 'make_plan' || name === 'update_plan' ? (
      <PlanBlock detail={detail} />
    ) : name === 'create_extension' || name === 'create_skill' ? (
      <ExtensionBlock detail={detail} />
    ) : name === 'remember' ? (
      <MemoryBlock detail={detail} />
    ) : name === 'set_project_name' ? (
      <NameBlock label="Rename project" detail={detail} />
    ) : name === 'set_session_name' ? (
      <NameBlock label="Rename session" detail={detail} />
    ) : null;
  // Nothing worth expanding (e.g. restart_preview with empty args) renders as
  // a static row — no chevron, no dropdown.
  const expandable = diff !== null || writeContent !== null || preview !== null || meaningfulDetail(detail) || result != null;
  const hasOutcome = Boolean(result) || (name === 'screenshot_app' && screenshots.length > 0);
  const header = (
    <>
      {expandable ? (
        open ? (
          <IconChevronDown className="h-3 w-3 shrink-0" />
        ) : (
          <IconChevronRight className="h-3 w-3 shrink-0" />
        )
      ) : (
        <span className="w-3 shrink-0" />
      )}
      <Icon className="h-3 w-3 shrink-0 text-faint" />
      <span className="shrink-0 text-text">{toolLabel(name, display)}</span>
      {label && <span className="min-w-0 flex-1 truncate text-faint">{label}</span>}
      {diff && (
        <span className="ml-auto flex shrink-0 items-center gap-1 font-mono">
          <span className="rounded bg-red-500/10 px-1 py-0.5 text-red-400">
            -{diff.removed.length}
          </span>
          <span className="rounded bg-emerald-500/10 px-1 py-0.5 text-emerald-400">
            +{diff.added.length}
          </span>
        </span>
      )}
      {hasOutcome &&
        (resultErr !== null ? (
          <IconX className="h-3 w-3 shrink-0 text-red-500" />
        ) : (
          <IconCheck className="h-3 w-3 shrink-0 text-emerald-500" />
        ))}
    </>
  );
  if (!expandable) {
    return (
      <div className="w-full overflow-hidden rounded-md border border-border bg-surface/50 font-mono text-[10px]">
        <div className="flex min-h-[26px] w-full items-center gap-1.5 px-2 py-1 text-left text-dim">
          {header}
        </div>
      </div>
    );
  }
  return (
    <div className="w-full overflow-hidden rounded-md border border-border bg-surface/50 font-mono text-[10px]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-[26px] w-full items-center gap-1.5 px-2 py-1 text-left text-dim transition-colors hover:text-text"
      >
        {header}
      </button>
      {open && (
        <>
          {diff ? (
            <StickToBottom className="max-h-60 overflow-auto border-t border-border/80 px-2 py-1.5 leading-relaxed">
              <DiffContext lines={diff.before} side="before" />
              {diff.removed.map((l, i) => (
                <div key={i} className="whitespace-pre-wrap break-words bg-red-500/10 text-red-400">
                  - {l}
                </div>
              ))}
              {diff.added.map((l, i) => (
                <div key={i} className="whitespace-pre-wrap break-words bg-emerald-500/10 text-emerald-400">
                  + {l}
                </div>
              ))}
              <DiffContext lines={diff.after} side="after" />
            </StickToBottom>
          ) : writeContent !== null ? (
            <StickToBottom className="max-h-60 overflow-auto whitespace-pre-wrap break-words border-t border-border/80 px-3 py-2 font-mono text-[11px] leading-relaxed text-subtle">
              {writeHtml !== null ? (
                <div dangerouslySetInnerHTML={{ __html: writeHtml }} />
              ) : (
                writeContent
              )}
            </StickToBottom>
          ) : preview !== null ? (
            <>{preview}</>
          ) : null}
          {result &&
            (resultErr !== null ? (
              <div className="border-t border-red-500/30 px-3 py-2 text-[11px] leading-relaxed text-red-400">
                {resultErr}
              </div>
            ) : result.display !== undefined ? (
              <DisplayBlock display={result.display} />
            ) : sub ? (
              <DelegateResultBlock detail={result.detail} />
            ) : name === 'screenshot_app' && screenshots.length > 0 ? null : (
              <ToolBody detail={result.detail} />
            ))}
          {/* A generic tool shows its raw JSON arguments. When there is also a
              result, the arguments collapse behind a toggle — otherwise the
              card is a nice result glued to a JSON input, which is what the
              "split screen" complaint was about. */}
          {diff === null &&
            writeContent === null &&
            preview === null &&
            meaningfulDetail(detail) &&
            (result ? (
              <InputDetails>
                <ToolBody detail={detail} />
              </InputDetails>
            ) : (
              <ToolBody detail={detail} />
            ))}
        </>
      )}
    </div>
  );
}

// The raw JSON arguments of a generic tool, hidden behind a toggle when the
// card also shows a result, so a nice result is not glued to a JSON input.
function InputDetails({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-t border-border/80">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-1 px-2 py-1 text-left font-mono text-[10px] text-faint transition-colors hover:text-dim"
      >
        {open ? (
          <IconChevronDown className="h-3 w-3" />
        ) : (
          <IconChevronRight className="h-3 w-3" />
        )}
        Input
      </button>
      {open && children}
    </div>
  );
}

// Parses a tool result's JSON exitCode, or null when the result is not the
// run_command shape (an error string or another tool's output).
function runExitCode(detail: string): number | null {
  try {
    const d = JSON.parse(detail) as { exitCode?: number };
    return typeof d.exitCode === 'number' ? d.exitCode : null;
  } catch {
    return null;
  }
}

// Tool call/result body: JSON is pretty-printed by default (Raw toggle) and
// syntax-highlighted; anything else renders as-is. The global default comes
// from Settings → Appearance → Tool calls.
function ToolBody({ detail }: { detail: string }) {
  const [pretty, setPretty] = useState(() => getJsonPretty());
  const parsed = useMemo(() => {
    try {
      return JSON.parse(detail) as unknown;
    } catch {
      return null;
    }
  }, [detail]);
  const shown = parsed !== null && pretty ? JSON.stringify(parsed, null, 2) : detail;
  const html = parsed !== null ? hljs.highlight(shown, { language: 'json' }).value : null;
  return (
    <div className="relative border-t border-border/80">
      {parsed !== null && (
        <button
          type="button"
          onClick={() => setPretty((p) => !p)}
          title={pretty ? 'Show the raw JSON' : 'Pretty-print the JSON'}
          className="absolute right-2 top-2 z-10 rounded-md border border-border bg-surface px-1.5 py-0.5 font-sans text-[10px] text-dim transition-colors hover:text-text"
        >
          {pretty ? 'Raw' : 'Pretty'}
        </button>
      )}
      {html !== null ? (
        <StickToBottom className="max-h-60 overflow-auto whitespace-pre-wrap break-words px-3 py-2 font-mono text-[11px] leading-relaxed text-subtle">
          <div dangerouslySetInnerHTML={{ __html: html }} />
        </StickToBottom>
      ) : (
        <StickToBottom className="max-h-60 overflow-auto whitespace-pre-wrap break-words px-3 py-2 font-mono text-[11px] leading-relaxed text-subtle">
          {detail}
        </StickToBottom>
      )}
    </div>
  );
}

// A command tool call (run_command, git) and its result merged into one card:
// the header carries the command with a plain ✓/✗ status; expanding shows a
// code block with the command line followed by the raw output — not the JSON
// envelope.
function RunCommandBlock({
  name,
  command,
  result,
}: {
  name: string;
  command: string;
  result: ToolCall;
}) {
  const [open, setOpen] = useState(false);
  const display = useToolDisplay(name);
  const exitCode = runExitCode(result.detail);
  const Icon = toolIcon(name, display);
  return (
    <div className="w-full overflow-hidden rounded-md border border-border bg-surface/50 font-mono text-[10px]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-[26px] w-full items-center gap-1.5 px-2 py-1 text-left text-dim transition-colors hover:text-text"
      >
        {open ? (
          <IconChevronDown className="h-3 w-3 shrink-0" />
        ) : (
          <IconChevronRight className="h-3 w-3 shrink-0" />
        )}
        <Icon className="h-3 w-3 shrink-0 text-faint" />
        <span className="shrink-0 text-text">{toolLabel(name, display)}</span>
        <span className="min-w-0 flex-1 truncate text-faint">{command}</span>
        {exitCode === 0 && <IconCheck className="h-3 w-3 shrink-0 text-emerald-500" />}
        {exitCode !== null && exitCode !== 0 && <IconX className="h-3 w-3 shrink-0 text-red-500" />}
      </button>
      {open && <RunCommandOutput command={command} detail={result.detail} />}
    </div>
  );
}

// The expanded run_command body: `$ <command>` followed by the raw output.
// Falls back to the raw result when it isn't the {exitCode, output} shape
// (e.g. an error string).
function RunCommandOutput({ command, detail }: { command: string; detail: string }) {
  const output = useMemo(() => {
    try {
      const d = JSON.parse(detail) as { output?: unknown };
      return typeof d.output === 'string' ? d.output : null;
    } catch {
      return null;
    }
  }, [detail]);
  return (
    <StickToBottom className="max-h-60 overflow-auto whitespace-pre overflow-x-auto break-normal border-t border-border/80 px-3 py-2 font-mono text-[11px] leading-relaxed">
      <span className="text-accent">$ {command}</span>
      {'\n'}
      {output === null ? (
        <span className="text-subtle">{detail}</span>
      ) : output === '' ? (
        <span className="text-faint">(no output)</span>
      ) : (
        <span className="text-subtle whitespace-pre">{output}</span>
      )}
    </StickToBottom>
  );
}

// A search_files call and its result merged into one card: the header shows
// the query and match count, expanding lists the file hits and the content
// matches instead of the raw JSON envelope.
function SearchFilesBlock({ query, result }: { query: string; result: ToolCall }) {
  const [open, setOpen] = useState(false);
  const parsed = useMemo(() => {
    try {
      return JSON.parse(result.detail) as {
        files?: string[];
        matches?: { path: string; line: number; text: string }[];
        note?: string;
      };
    } catch {
      return null;
    }
  }, [result.detail]);
  const files = parsed?.files ?? [];
  const matches = parsed?.matches ?? [];
  const count = files.length + matches.length;
  return (
    <div className="overflow-hidden rounded-md border border-border bg-surface/50 text-[10px]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-[26px] w-full items-center gap-1.5 px-2 py-1 text-left text-dim transition-colors hover:text-text"
      >
        {open ? (
          <IconChevronDown className="h-3 w-3 shrink-0" />
        ) : (
          <IconChevronRight className="h-3 w-3 shrink-0" />
        )}
        <IconSearch className="h-3 w-3 shrink-0 text-faint" />
        <span className="shrink-0 text-text">{toolLabel('search_files')}</span>
        <span className="min-w-0 flex-1 truncate text-faint">{query}</span>
        <span className="shrink-0 text-faint">
          {count > 0 ? `${count} match${count === 1 ? '' : 'es'}` : 'no matches'}
        </span>
      </button>
      {open && (
        <div className="border-t border-border/80 px-3 py-2">
          {parsed === null ? (
            <pre className="whitespace-pre-wrap break-words font-mono text-[11px] text-subtle">
              {result.detail}
            </pre>
          ) : count === 0 ? (
            <p className="text-[11px] text-faint">{parsed.note ?? 'No matches.'}</p>
          ) : (
            <div className="flex flex-col gap-2">
              {files.length > 0 && (
                <div className="flex flex-col gap-0.5">
                  <span className="font-sans text-[10px] uppercase tracking-wide text-faint">
                    Files
                  </span>
                  {files.map((f, i) => (
                    <span key={i} className="truncate font-mono text-[11px] text-subtle">
                      {f}
                    </span>
                  ))}
                </div>
              )}
              {matches.length > 0 && (
                <div className="flex flex-col gap-1">
                  <span className="font-sans text-[10px] uppercase tracking-wide text-faint">
                    Matches
                  </span>
                  {matches.map((m, i) => (
                    <div key={i} className="min-w-0">
                      <span className="font-mono text-[10px] text-faint">
                        {m.path}:{m.line}
                      </span>
                      <div className="truncate font-mono text-[11px] text-subtle">{m.text}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// A search_memories call and its result: the header shows the query and hit
// count, expanding lists the matched memories with their relevance and tags
// instead of the raw JSON.
function SearchMemoriesBlock({ query, result }: { query: string; result: ToolCall }) {
  const [open, setOpen] = useState(false);
  const parsed = useMemo(() => {
    try {
      return JSON.parse(result.detail) as {
        results?: {
          id: number;
          category?: string;
          content: string;
          relevance?: number;
          tags?: string;
        }[];
        note?: string;
      };
    } catch {
      return null;
    }
  }, [result.detail]);
  const rows = parsed?.results ?? [];
  return (
    <div className="overflow-hidden rounded-md border border-border bg-surface/50 text-[10px]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-[26px] w-full items-center gap-1.5 px-2 py-1 text-left text-dim transition-colors hover:text-text"
      >
        {open ? (
          <IconChevronDown className="h-3 w-3 shrink-0" />
        ) : (
          <IconChevronRight className="h-3 w-3 shrink-0" />
        )}
        <IconBrain className="h-3 w-3 shrink-0 text-faint" />
        <span className="shrink-0 text-text">{toolLabel('search_memories')}</span>
        <span className="min-w-0 flex-1 truncate text-faint">{query}</span>
        <span className="shrink-0 text-faint">
          {rows.length > 0 ? `${rows.length} found` : 'none'}
        </span>
      </button>
      {open && (
        <div className="border-t border-border/80 px-3 py-2">
          {parsed === null ? (
            <pre className="whitespace-pre-wrap break-words font-mono text-[11px] text-subtle">
              {result.detail}
            </pre>
          ) : rows.length === 0 ? (
            <p className="text-[11px] text-faint">{parsed.note ?? 'No matching memories.'}</p>
          ) : (
            <div className="flex flex-col gap-2">
              {rows.map((r) => (
                <div key={r.id} className="flex flex-col gap-1">
                  <p className="whitespace-pre-wrap break-words text-[11px] text-text">
                    {r.content}
                  </p>
                  <div className="flex flex-wrap items-center gap-1">
                    {r.category && (
                      <span className="rounded-full border border-border px-1.5 py-0.5 text-[10px] text-subtle">
                        {r.category}
                      </span>
                    )}
                    {typeof r.relevance === 'number' && (
                      <span className="text-[10px] text-faint">
                        {Math.round(r.relevance * 100)}%
                      </span>
                    )}
                    {r.tags
                      ?.split(',')
                      .map((t) => t.trim())
                      .filter(Boolean)
                      .map((t) => (
                        <span
                          key={t}
                          className="rounded-full border border-border bg-bg px-1.5 py-0.5 text-[10px] text-subtle"
                        >
                          {t}
                        </span>
                      ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// set_project_name / set_session_name render their new name instead of the
// {"name":…} envelope.
function NameBlock({ label, detail }: { label: string; detail: string }) {
  let name = '';
  try {
    const a = JSON.parse(detail) as { name?: unknown };
    if (typeof a.name === 'string') name = a.name;
  } catch {
    name = detail;
  }
  return (
    <div className="border-t border-border/80 px-3 py-2 text-[11px] text-subtle">
      {label} to <span className="text-text">{name}</span>
    </div>
  );
}

// Parses a tool result's JSON error payload into a readable message, or null
// when the result isn't an error. Handles the JSON error shapes
// {"success":false,"error":{...}} / {"error":"..."} and, for tools whose
// success is always JSON with "ok":true, a bare non-JSON error string.
function toolErrorMessage(detail: string): string | null {
  const t = detail.trim();
  if (!t) return null;
  try {
    const d = JSON.parse(t) as Record<string, unknown>;
    if (d && typeof d === 'object') {
      if (d.ok === true) return null;
      const e = d.error;
      if (typeof e === 'string' && e) return e;
      if (e && typeof e === 'object') {
        const msg = (e as { message?: unknown }).message;
        if (typeof msg === 'string' && msg) return msg;
      }
      if (d.success === false || 'error' in d) return t;
      return null;
    }
    return null;
  } catch {
    // Not JSON — a bare error string (e.g. "error: old_string not found …").
    return t;
  }
}

// A read_file call and its result merged into one card: the header shows the
// path with a ✓, expanding shows the file's content directly — not the JSON
// envelope. A failed read shows the error like a failed command.
function ReadFileBlock({ path, result }: { path: string; result: ToolCall }) {
  const [open, setOpen] = useState(false);
  const err = result ? toolErrorMessage(result.detail) : null;
  const content = useMemo(() => {
    if (err || !result) return null;
    try {
      const d = JSON.parse(result.detail) as { content?: unknown };
      return typeof d.content === 'string' ? d.content : null;
    } catch {
      return null;
    }
  }, [err, result]);
  const html = useMemo(
    () => (content !== null ? highlightFile(content, path) : null),
    [content, path],
  );
  return (
    <div className="w-full overflow-hidden rounded-md border border-border bg-surface/50 font-mono text-[10px]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-[26px] w-full items-center gap-1.5 px-2 py-1 text-left text-dim transition-colors hover:text-text"
      >
        {open ? (
          <IconChevronDown className="h-3 w-3 shrink-0" />
        ) : (
          <IconChevronRight className="h-3 w-3 shrink-0" />
        )}
        <IconFile className="h-3 w-3 shrink-0 text-faint" />
        <span className="shrink-0 text-text">{toolLabel('read_file')}</span>
        <span className="min-w-0 flex-1 truncate text-faint">{path}</span>
        {err ? <IconX className="h-3 w-3 shrink-0 text-red-500" /> : <IconCheck className="h-3 w-3 shrink-0 text-emerald-500" />}
      </button>
      {open && (
        err ? (
          <div className="border-t border-red-500/30 px-3 py-2 text-[11px] leading-relaxed text-red-400">
            {err}
          </div>
        ) : content !== null ? (
          <StickToBottom className="max-h-60 overflow-auto whitespace-pre-wrap break-words border-t border-border/80 px-3 py-2 text-[11px] leading-relaxed text-subtle">
            {html !== null ? (
              <div dangerouslySetInnerHTML={{ __html: html }} />
            ) : (
              content
            )}
          </StickToBottom>
        ) : result ? (
          <ToolBody detail={result.detail} />
        ) : null
      )}
    </div>
  );
}

// A failed edit_file shown like a failed command: a red ✗ row that expands to
// the error message, rather than a JSON blob.
function EditFileError({ detail }: { detail: string }) {
  const [open, setOpen] = useState(false);
  const err = toolErrorMessage(detail);
  if (err === null) return <ToolResultBlock name="edit_file" detail={detail} />;
  return (
    <div className="w-full overflow-hidden rounded-md border border-red-500/30 bg-surface/50 font-mono text-[10px]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-[26px] w-full items-center gap-1.5 px-2 py-1 text-left text-dim transition-colors hover:text-text"
      >
        {open ? (
          <IconChevronDown className="h-3 w-3 shrink-0" />
        ) : (
          <IconChevronRight className="h-3 w-3 shrink-0" />
        )}
        <IconCode className="h-3 w-3 shrink-0 text-faint" />
        <span className="shrink-0 text-text">{toolLabel('edit_file')}</span>
        <IconX className="h-3 w-3 shrink-0 text-red-500" />
      </button>
      {open && (
        <div className="border-t border-red-500/30 px-3 py-2 text-[11px] leading-relaxed text-red-400">
          {err}
        </div>
      )}
    </div>
  );
}

// Renders the inside of a set_todos tool chip when expanded: just the todo
// list. The chip's header already shows the tool name and count, so this is
// body-only — no repeating "Update todos N todos".
// make_plan / update_plan carry the plan as a strict JSON string in their
// arguments. Rendering that string as markdown prints the JSON, so parse it and
// show the plan itself: the goal, each feature with its status, the invariants
// and the checkpoints. A plan that is not that shape falls back to markdown.
type PlanView = {
  goal: string;
  features: { id: string; description: string; dependsOn: string[]; status: string }[];
  invariants: string[];
  checkpoints: { step: number; action: string; verification: string }[];
  estimatedTurns: number | null;
  deviations: string[];
  markdown: string;
};

const PLAN_STATUS: Record<string, string> = {
  done: 'text-emerald-500',
  complete: 'text-emerald-500',
  completed: 'text-emerald-500',
  in_progress: 'text-accent',
  active: 'text-accent',
  blocked: 'text-red-500',
};

function parsePlan(detail: string): PlanView | null {
  const empty: PlanView = {
    goal: '',
    features: [],
    invariants: [],
    checkpoints: [],
    estimatedTurns: null,
    deviations: [],
    markdown: '',
  };
  let raw = '';
  try {
    const a = JSON.parse(detail) as { plan?: unknown };
    if (typeof a.plan === 'string') raw = a.plan.trim();
    else if (a.plan && typeof a.plan === 'object') raw = JSON.stringify(a.plan);
  } catch {
    return null;
  }
  if (!raw) return null;
  const strings = (v: unknown) =>
    Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return { ...empty, markdown: raw };
    const features = (Array.isArray(p.features) ? p.features : []).map((f) => {
      const o = (f ?? {}) as Record<string, unknown>;
      return {
        id: typeof o.id === 'string' ? o.id : '',
        description: typeof o.description === 'string' ? o.description : '',
        dependsOn: strings(o.depends_on),
        status: typeof o.status === 'string' ? o.status : '',
      };
    });
    const checkpoints = (Array.isArray(p.checkpoints) ? p.checkpoints : []).map((c) => {
      const o = (c ?? {}) as Record<string, unknown>;
      return {
        step: typeof o.step === 'number' ? o.step : 0,
        action: typeof o.action === 'string' ? o.action : '',
        verification: typeof o.verification === 'string' ? o.verification : '',
      };
    });
    const goal = typeof p.goal === 'string' ? p.goal : '';
    if (!goal && features.length === 0 && checkpoints.length === 0) {
      return { ...empty, markdown: raw };
    }
    return {
      goal,
      features,
      invariants: strings(p.invariants),
      checkpoints,
      estimatedTurns: typeof p.estimated_turns === 'number' ? p.estimated_turns : null,
      deviations: strings(p.deviations),
      markdown: '',
    };
  } catch {
    // A markdown plan rather than JSON.
    return { ...empty, markdown: raw };
  }
}

function PlanBlock({ detail }: { detail: string }) {
  const plan = useMemo(() => parsePlan(detail), [detail]);
  if (!plan) return null;
  if (plan.markdown) {
    return (
      <div className="max-h-72 overflow-auto border-t border-border/80 px-2.5 py-2 font-sans text-[11px] leading-relaxed">
        <Markdown text={plan.markdown} />
      </div>
    );
  }
  return (
    <div className="max-h-72 overflow-auto border-t border-border/80 px-2.5 py-2 font-sans text-[11px] leading-relaxed">
      {plan.goal && <p className="text-text">{plan.goal}</p>}
      {plan.features.length > 0 && (
        <ul className="mt-1.5 flex flex-col gap-1">
          {plan.features.map((f, i) => (
            <li key={i} className="flex items-start gap-1.5">
              {f.id && (
                <span className="shrink-0 rounded bg-border/60 px-1 font-mono text-[10px] text-dim">
                  {f.id}
                </span>
              )}
              <span className="min-w-0 flex-1 text-subtle">{f.description}</span>
              {f.dependsOn.length > 0 && (
                <span className="shrink-0 text-[10px] text-faint">after {f.dependsOn.join(', ')}</span>
              )}
              <span
                className={`shrink-0 text-[10px] font-medium ${PLAN_STATUS[f.status] ?? 'text-faint'}`}
              >
                {f.status || 'pending'}
              </span>
            </li>
          ))}
        </ul>
      )}
      {plan.invariants.length > 0 && (
        <div className="mt-2">
          <div className="text-[10px] font-medium uppercase tracking-wide text-faint">Invariants</div>
          <ul className="mt-0.5 flex flex-col gap-0.5">
            {plan.invariants.map((inv, i) => (
              <li key={i} className="flex items-start gap-1.5 text-subtle">
                <span className="mt-[5px] h-1 w-1 shrink-0 rounded-full bg-faint" />
                <span className="min-w-0 flex-1">{inv}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {plan.checkpoints.length > 0 && (
        <div className="mt-2">
          <div className="text-[10px] font-medium uppercase tracking-wide text-faint">Checkpoints</div>
          <ol className="mt-0.5 flex flex-col gap-0.5">
            {plan.checkpoints.map((c, i) => (
              <li key={i} className="flex items-start gap-1.5">
                <span className="shrink-0 font-mono text-[10px] text-faint">{c.step || i + 1}.</span>
                <span className="min-w-0 flex-1">
                  <span className="text-subtle">{c.action}</span>
                  {c.verification && <span className="block text-faint">{c.verification}</span>}
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}
      {plan.deviations.length > 0 && (
        <div className="mt-2">
          <div className="text-[10px] font-medium uppercase tracking-wide text-faint">Deviations</div>
          <ul className="mt-0.5 flex flex-col gap-0.5">
            {plan.deviations.map((d, i) => (
              <li key={i} className="text-subtle">
                {d}
              </li>
            ))}
          </ul>
        </div>
      )}
      {plan.estimatedTurns !== null && (
        <div className="mt-2 text-[10px] text-faint">Estimated {plan.estimatedTurns} turns</div>
      )}
    </div>
  );
}

// create_extension's arguments are the whole source file, which is useless as a
// one-line summary. The expanded body shows what the extension is instead.
function ExtensionBlock({ detail }: { detail: string }) {
  const info = useMemo(() => {
    try {
      const a = JSON.parse(detail) as { id?: unknown; description?: unknown };
      return {
        id: typeof a.id === 'string' ? a.id : '',
        description: typeof a.description === 'string' ? a.description : '',
      };
    } catch {
      return { id: '', description: '' };
    }
  }, [detail]);
  if (!info.id && !info.description) return null;
  return (
    <div className="border-t border-border/80 px-2.5 py-2 font-sans text-[11px]">
      {info.id && <div className="font-mono text-text">{info.id}</div>}
      {info.description && <p className="mt-0.5 leading-relaxed text-dim">{info.description}</p>}
    </div>
  );
}

function TodoListBlock({ detail }: { detail: string }) {
  const todos = useMemo(() => {
    try {
      const a = JSON.parse(detail) as {
        todos?: { title?: string; done?: boolean; status?: Todo['status'] }[];
      };
      return Array.isArray(a.todos)
        ? a.todos.map((t) => ({
            title: typeof t.title === 'string' ? t.title : '',
            done: t.done === true || t.status === 'done',
            status: t.status,
          }))
        : [];
    } catch {
      return [];
    }
  }, [detail]);
  if (todos.length === 0) return null;
  return (
    <div className="flex max-h-60 flex-col overflow-auto border-t border-border/80 px-2 py-1.5">
      {todos.map((t, i) => (
        <div key={i} className="flex items-start gap-1.5 px-1 py-0.5">
          {t.done ? (
            <IconCheck className="mt-0.5 h-3 w-3 shrink-0 text-emerald-500" />
          ) : (
            <span className="mt-0.5 h-3 w-3 shrink-0 rounded-sm border border-border" />
          )}
          <span className="whitespace-pre-wrap break-words text-subtle">{t.title}</span>
        </div>
      ))}
    </div>
  );
}

// The inside of a remember tool chip: the remembered text. Body only — the
// chip's header already labels it and shows the content.
function MemoryBlock({ detail }: { detail: string }) {
  const content = useMemo(() => {
    try {
      const a = JSON.parse(detail) as { content?: unknown };
      return typeof a.content === 'string' ? a.content : null;
    } catch {
      return null;
    }
  }, [detail]);
  if (content === null) return null;
  return (
    <div className="whitespace-pre-wrap break-words border-t border-border/80 px-3 py-2 text-[11px] leading-relaxed text-subtle">
      {content}
    </div>
  );
}

// Renders an assistant message's tool calls and results as one column, pairing
// each run_command call with its result (both lists are in chronological
// order) so they show as a single block.
// One-line summary of an assistant message's tool activity, e.g.
// "Read 2 files · Made 1 edit · Ran 1 command". Reads and listings are
// skipped — they are context, not actions.
function summarizeTools(calls: ToolCall[], results: ToolCall[]): string {
  // Each tool appears as a call and again as its result — count each tool
  // once, using the larger of the two lists when a call is still in flight
  // or a result arrived without its call.
  const counts = new Map<string, number>();
  const tally = (list: ToolCall[]) => {
    const per = new Map<string, number>();
    for (const c of list) per.set(c.name, (per.get(c.name) ?? 0) + 1);
    for (const [k, v] of per) counts.set(k, Math.max(counts.get(k) ?? 0, v));
  };
  tally(calls);
  tally(results);
  const n = (k: string) => counts.get(k) ?? 0;
  const plural = (x: number, s: string) => `${x} ${s}${x === 1 ? '' : 's'}`;
  const parts: string[] = [];
  if (n('read_file') > 0) parts.push(`Read ${plural(n('read_file'), 'file')}`);
  const files = n('write_file') + n('edit_file') + n('delete_file') + n('move_file');
  if (files > 0) parts.push(`Made ${plural(files, 'edit')}`);
  if (n('run_command') + n('run_command_background') > 0) {
    // Just the count — naming commands makes the summary noisy.
    parts.push(`Ran ${plural(n('run_command') + n('run_command_background'), 'command')}`);
  }
  if (n('fetch_url') > 0) parts.push(`Fetched ${plural(n('fetch_url'), 'page')}`);
  if (n('screenshot_app') > 0) parts.push(`Took ${plural(n('screenshot_app'), 'screenshot')}`);
  if (n('set_todos') > 0) parts.push('Updated todos');
  if (n('restart_preview') > 0) parts.push('Restarted preview');
  const mem = n('remember') + n('forget');
  if (mem > 0) parts.push(`Updated ${plural(mem, 'memory')}`);
  const skipped = new Set([
    'write_file', 'edit_file', 'delete_file', 'move_file', 'run_command', 'read_file',
    'fetch_url', 'screenshot_app', 'set_todos', 'restart_preview', 'remember', 'forget',
    'ask_user', 'list_files', 'search_files',
  ]);
  const other = [...counts.entries()].filter(([k]) => !skipped.has(k)).reduce((a, [, v]) => a + v, 0);
  if (other > 0) parts.push(`Ran ${plural(other, 'tool')}`);
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  if (parts.length === 0) return `${total} tool call${total === 1 ? '' : 's'}`;
  return parts.join(' · ');
}

// The pieces one assistant message contributes to the tool collapse: its
// reasoning, its tool calls/results (ask_user split out), and the ask itself.
type CollapseData = {
  /** Assistant text that accompanied the tool calls (shown in group expands). */
  content?: string;
  reasoning?: string;
  calls: ToolCall[];
  results: ToolCall[];
  ask: { questions: AskQuestionView[]; result?: AskResultView; failed?: boolean } | null;
  askCount: number;
  /** A finished background command's result row, folded into the turn group. */
  background?: { key: string; text: string };
};

function collapseData(item: MsgItem): CollapseData {
  const askCall = item.toolCalls?.find((c) => c.name === 'ask_user');
  const askResult = item.toolResults?.find((r) => r.name === 'ask_user');
  const ask = askCall
    ? {
        questions: askQuestions(askCall.detail),
        result: askResult ? askResultOf(askResult.detail) : undefined,
      }
    : null;
  return {
    content: item.content,
    reasoning: item.reasoning,
    calls: (item.toolCalls ?? []).filter((c) => c.name !== 'ask_user'),
    results: (item.toolResults ?? []).filter((r) => r.name !== 'ask_user'),
    ask: ask
      ? { ...ask, failed: ask.result !== undefined && ask.result.answers.length === 0 }
      : null,
    askCount: ask ? ask.questions.length : 0,
    background: item.background ? { key: item.key, text: item.content } : undefined,
  };
}

// The expanded body of a collapse entry: reasoning, tool blocks, and the ask.
function CollapsedToolBlocks({
  d,
  onAskAnswered,
  onOpenBackground,
}: {
  d: CollapseData;
  onAskAnswered: (result: AskResultView) => void;
  onOpenBackground?: (text: string) => void;
}) {
  return (
    <>
      {d.reasoning && <ReasoningBlock text={d.reasoning} autoOpen={false} />}
      {d.content && d.content.trim() && (
        <div className="min-w-0 px-0.5">
          <Markdown text={d.content} />
        </div>
      )}
      <ToolBlocks calls={d.calls} results={d.results} />
      {d.background && onOpenBackground && (
        <BackgroundResultRow text={d.background.text} onOpen={onOpenBackground} />
      )}
      {d.ask && (
        <AskBlock
          questions={d.ask.questions}
          result={d.ask.result}
          failed={d.ask.failed}
          onAnswer={onAskAnswered}
        />
      )}
    </>
  );
}

function collapseSummary(
  calls: ToolCall[],
  results: ToolCall[],
  askCount: number,
  backgroundCount = 0,
): string {
  const summary = calls.length + results.length > 0 ? summarizeTools(calls, results) : '';
  const askPart =
    askCount > 0 ? `Asked user ${askCount === 1 ? '1 question' : `${askCount} questions`}` : '';
  const bgPart =
    backgroundCount > 0
      ? `Ran ${backgroundCount === 1 ? '1 background command' : `${backgroundCount} background commands`}`
      : '';
  return [summary, bgPart, askPart].filter(Boolean).join(' · ');
}

// Collapses an assistant message's reasoning and tool calls into a single
// summary line (e.g. "Made 1 edit · Ran 1 command: npm test"); expanding
// shows the individual blocks. It starts expanded while the message is still
// streaming and only collapses once everything inside has completed. Toggle
// in Settings → Appearance → Tool calls.
function CollapsedTools({
  d,
  streaming,
  holdOpen,
  onAskAnswered,
}: {
  d: CollapseData;
  streaming: boolean;
  /**
   * The turn this row belongs to is still live (streaming, or a run we are
   * watching from outside). A row that was already finished when the reader
   * left must not snap shut while the rest of the turn is still working — the
   * whole turn opens and closes together.
   */
  holdOpen?: boolean;
  onAskAnswered: (result: AskResultView) => void;
}) {
  const { reasoning, calls, results, ask, askCount } = d;
  // A pending question must stay visible so it can be answered — only
  // collapse once it has answers (or failed); manual toggles are respected.
  const pendingAsk = ask != null && ask.result === undefined && !ask.failed;
  const [open, setOpen] = useState(streaming || holdOpen || pendingAsk);
  useEffect(() => {
    if (streaming || holdOpen) setOpen(true);
    else if (!pendingAsk) setOpen(false);
  }, [streaming, holdOpen, pendingAsk]);
  const fullSummary = collapseSummary(calls, results, askCount, d.background ? 1 : 0);
  const hasTools = calls.length + results.length > 0 || askCount > 0 || !!d.background;
  return (
    <div className="text-[10px]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-[26px] w-full items-center gap-1.5 px-1 py-1 text-left text-dim transition-colors hover:text-text"
      >
        {open ? (
          <IconChevronDown className="h-3 w-3 shrink-0" />
        ) : (
          <IconChevronRight className="h-3 w-3 shrink-0" />
        )}
        {ask ? (
          <IconUser className="h-3 w-3 shrink-0 text-accent" />
        ) : hasTools ? (
          <IconWrench className="h-3 w-3 shrink-0 text-faint" />
        ) : (
          reasoning && <IconBrain className="h-3 w-3 shrink-0 text-accent" />
        )}
        <span className="min-w-0 flex-1 truncate text-faint">{fullSummary}</span>
      </button>
      {open && (
        <div className="flex flex-col gap-1.5 px-1 pb-1">
          <CollapsedToolBlocks d={d} onAskAnswered={onAskAnswered} />
        </div>
      )}
    </div>
  );
}

// Groups a run of consecutive collapsed tool summaries into one entry with a
// combined summary ("Read 4 files · Ran 2 commands"); expanding shows each
// message's blocks in order. Starts open while any member has an unanswered
// question.
function CollapsedToolsGroup({
  members,
  active = false,
  onAskAnswered,
  onOpenBackground,
}: {
  members: CollapseData[];
  /** The run is still going: this turn's work may still be growing. */
  active?: boolean;
  onAskAnswered: (result: AskResultView) => void;
  onOpenBackground?: (text: string) => void;
}) {
  const anyPendingAsk = members.some((m) => m.ask != null && m.ask.result === undefined && !m.ask.failed);
  const anyRunning = members.some((m) => m.calls.length > m.results.length);
  // Closed by default: a finished turn's work is one summary line. It opens on
  // its own only while the run is still adding to it, and closes again once the
  // run ends unless the reader opened it themselves.
  // An unanswered question is never hidden behind the toggle; tool calls open it
  // only while the run is still adding to them.
  const auto = anyPendingAsk || (active && anyRunning);
  const [open, setOpen] = useState(false);
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (auto) setOpen(true);
    else if (!active && !touched) setOpen(false);
  }, [auto, active, touched]);
  const calls = members.flatMap((m) => m.calls);
  const results = members.flatMap((m) => m.results);
  const askCount = members.reduce((a, m) => a + m.askCount, 0);
  const fullSummary = collapseSummary(
    calls,
    results,
    askCount,
    members.filter((m) => m.background).length,
  );
  const hasTools =
    calls.length + results.length > 0 || askCount > 0 || members.some((m) => m.background);
  const hasReasoning = members.some((m) => m.reasoning);
  return (
    <div className="text-[10px]">
      <button
        type="button"
        onClick={() => {
          setTouched(true);
          setOpen((o) => !o);
        }}
        className="flex min-h-[26px] w-full items-center gap-1.5 px-1 py-1 text-left text-dim transition-colors hover:text-text"
      >
        {open ? (
          <IconChevronDown className="h-3 w-3 shrink-0" />
        ) : (
          <IconChevronRight className="h-3 w-3 shrink-0" />
        )}
        {hasTools ? (
          <IconWrench className="h-3 w-3 shrink-0 text-faint" />
        ) : (
          hasReasoning && <IconBrain className="h-3 w-3 shrink-0 text-accent" />
        )}
        <span className="min-w-0 flex-1 truncate text-faint">{fullSummary}</span>
      </button>
      {open && (
        <div className="flex flex-col gap-1.5 px-1 pb-1">
          {members.map((m, j) => (
            <div key={j} className="flex flex-col gap-1.5">
              <CollapsedToolBlocks
                d={m}
                onAskAnswered={onAskAnswered}
                onOpenBackground={onOpenBackground}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ToolBlocks({ calls, results }: { calls: ToolCall[]; results: ToolCall[] }) {
  const out: ReactNode[] = [];
  // Pair each call with its result by name (first unused match), so the call
  // and its outcome render as one card instead of a call chip plus a separate
  // "result" block. A call with no result (still in flight) falls back to a
  // plain chip.
  const used = new Array(results.length).fill(false);
  const takeResult = (name: string): number => {
    for (let k = 0; k < results.length; k++) {
      if (!used[k] && results[k].name === name) return k;
    }
    return -1;
  };
  calls.forEach((tc, j) => {
    const k = takeResult(tc.name);
    const result = k >= 0 ? results[k] : undefined;
    if (k >= 0) used[k] = true;
    if (result && (tc.name === 'run_command' || tc.name === 'git')) {
      out.push(
        <RunCommandBlock
          key={`c${j}`}
          name={tc.name}
          command={chipLabel(tc.detail)}
          result={result}
        />,
      );
    } else if (result && tc.name === 'read_file') {
      out.push(<ReadFileBlock key={`c${j}`} path={chipLabel(tc.detail)} result={result} />);
    } else if (result && tc.name === 'search_files') {
      out.push(<SearchFilesBlock key={`c${j}`} query={chipLabel(tc.detail)} result={result} />);
    } else if (result && tc.name === 'search_memories') {
      out.push(<SearchMemoriesBlock key={`c${j}`} query={chipLabel(tc.detail)} result={result} />);
    } else {
      out.push(<ToolChip key={`c${j}`} {...tc} result={result} />);
    }
  });
  results.forEach((tr, j) => {
    if (used[j]) return;
    // A failed edit_file with no matching call renders as a red ✗ row.
    if (tr.name === 'edit_file' && toolErrorMessage(tr.detail) !== null) {
      out.push(<EditFileError key={`r${j}`} detail={tr.detail} />);
    } else {
      out.push(<ToolResultBlock key={`r${j}`} {...tr} />);
    }
  });
  return <div className="flex flex-col gap-1.5">{out}</div>;
}

type AskOptionView = { label: string; description?: string; preview?: string };
type AskQuestionView = { question: string; options: AskOptionView[]; multi?: boolean };
type AskAnswerView = {
  question: string;
  answer: string;
  /** The option labels picked, in pick order. */
  options?: string[];
  /** What the user typed in the free-text row. */
  text?: string;
};
/** An answered questionnaire: the answers plus the note on the ask as a whole. */
type AskResultView = { answers: AskAnswerView[]; globalNote?: string };

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

// An option is {label, description?, preview?}; older arguments (and older turn
// records) used bare strings, and both render the same.
function askOptionViews(value: unknown): AskOptionView[] {
  if (!Array.isArray(value)) return [];
  const out: AskOptionView[] = [];
  for (const o of value) {
    if (typeof o === 'string') {
      if (o.trim()) out.push({ label: o });
      continue;
    }
    if (!o || typeof o !== 'object') continue;
    const v = o as { label?: unknown; description?: unknown; preview?: unknown };
    const label = str(v.label);
    if (!label.trim()) continue;
    out.push({
      label,
      description: str(v.description).trim() || undefined,
      preview: str(v.preview).trim() || undefined,
    });
  }
  return out;
}

// Parses an ask_user tool call's arguments JSON into the question list
// ("questions" array, or a single "question" with options). Falls back to the
// raw detail (a plain question string) when it isn't JSON.
function askQuestions(detail: string): AskQuestionView[] {
  try {
    const a = JSON.parse(detail) as {
      question?: unknown;
      options?: unknown;
      multi?: unknown;
      questions?: unknown;
    };
    const clean = (q: {
      question?: unknown;
      options?: unknown;
      multi?: unknown;
    }): AskQuestionView | null => {
      const question = str(q.question);
      if (!question.trim()) return null;
      return {
        question,
        options: askOptionViews(q.options),
        multi: q.multi === true,
      };
    };
    if (Array.isArray(a.questions)) {
      const list = a.questions
        .filter((q): q is { question?: unknown; options?: unknown; multi?: unknown } => !!q && typeof q === 'object')
        .map(clean)
        .filter((q): q is AskQuestionView => q !== null);
      if (list.length > 0) return list;
    }
    const single = clean(a);
    if (single) return [single];
    return [{ question: detail, options: [] }];
  } catch {
    return [{ question: detail, options: [] }];
  }
}

// Maps an array of {question,answer,options,text} objects to views, dropping
// blanks.
function parseAnswerList(value: unknown): AskAnswerView[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((a): a is Record<string, unknown> => typeof a === 'object' && a !== null)
    .map((a) => {
      const options = Array.isArray(a.options)
        ? a.options.filter((o): o is string => typeof o === 'string')
        : [];
      return {
        question: str(a.question),
        answer: str(a.answer),
        options: options.length > 0 ? options : undefined,
        text: str(a.text) || undefined,
      };
    })
    .filter((a) => a.answer !== '');
}

// An answer can itself be a stringified [{question,answer}] array: an older
// client stored the whole response payload as the answer, and the display
// payload built from it keeps that string. Unwrap it so the JSON never reaches
// the transcript.
function unwrapAnswer(answer: string): AskAnswerView[] {
  try {
    const parsed = JSON.parse(answer) as unknown;
    return parseAnswerList(
      Array.isArray(parsed) ? parsed : (parsed as { answers?: unknown } | null)?.answers,
    );
  } catch {
    return [];
  }
}

// Normalizes the answers of a result or a display payload, unwrapping any
// answer that is itself a stringified array.
function normalizeAnswers(value: unknown): AskAnswerView[] {
  const out: AskAnswerView[] = [];
  for (const a of parseAnswerList(value)) {
    const nested = unwrapAnswer(a.answer);
    if (nested.length > 0) out.push(...nested);
    else out.push(a);
  }
  return out;
}

// Extracts the answered questionnaire from an ask_user tool result: multi- and
// single-question results are {"answer"/"answers":…, "globalNote":…}. A bare
// array of {question,answer} (what some paths store) is accepted too.
function askResultOf(detail: string): AskResultView {
  try {
    const parsed = JSON.parse(detail) as unknown;
    const r = (Array.isArray(parsed) ? { answers: parsed } : parsed) as {
      answer?: unknown;
      answers?: unknown;
      globalNote?: unknown;
    };
    const globalNote = str(r.globalNote).trim() || undefined;
    const list = normalizeAnswers(r.answers);
    if (list.length > 0) return { answers: list, globalNote };
    if (typeof r.answer === 'string' && r.answer !== '') {
      const nested = unwrapAnswer(r.answer);
      if (nested.length > 0) return { answers: nested, globalNote };
      return { answers: [{ question: '', answer: r.answer }], globalNote };
    }
    return { answers: [], globalNote };
  } catch {
    return { answers: [] };
  }
}

// Answers in progress for an ask_user questionnaire, keyed by the questions
// asked. The ask block lives in the transcript, so anything that rebuilds the
// transcript — a dropped live stream (the watch effect reloads it), the app
// returning from the background, a PWA relaunch — remounts the block, and its
// local state would otherwise throw away every option and every keystroke the
// user had put into the form. sessionStorage so a relaunch keeps it too, and
// bounded because only the asks still open in this tab matter.
const ASK_DRAFTS_KEY = 'v1-ask-drafts-v2';
const ASK_DRAFT_LIMIT = 8;
type AskDraft = { picks: string[][]; texts: string[]; globalNote: string };

function emptyAskDraft(questions: AskQuestionView[]): AskDraft {
  return {
    picks: questions.map(() => []),
    texts: questions.map(() => ''),
    globalNote: '',
  };
}

function readAskDrafts(): Record<string, AskDraft> {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(ASK_DRAFTS_KEY) ?? '{}') as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, AskDraft>;
  } catch {
    return {};
  }
}

// The questions themselves are the identity: a reloaded or replayed ask carries
// no request id here, and the signature survives it unchanged.
function askDraftSignature(questions: AskQuestionView[]): string {
  return questions
    .map((q) => `${q.question}\u0000${q.options.map((o) => o.label).join('\u0001')}`)
    .join('\u0002');
}

function loadAskDraft(questions: AskQuestionView[]): AskDraft | null {
  const d = readAskDrafts()[askDraftSignature(questions)];
  if (!d || !Array.isArray(d.picks) || !Array.isArray(d.texts)) return null;
  if (d.picks.length !== questions.length || d.texts.length !== questions.length) return null;
  return {
    picks: d.picks.map((p) =>
      Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : [],
    ),
    texts: d.texts.map((x) => (typeof x === 'string' ? x : '')),
    globalNote: typeof d.globalNote === 'string' ? d.globalNote : '',
  };
}

function storeAskDraft(signature: string, draft: AskDraft | null) {
  const all = readAskDrafts();
  delete all[signature];
  if (draft) all[signature] = draft;
  for (const k of Object.keys(all).slice(0, Math.max(0, Object.keys(all).length - ASK_DRAFT_LIMIT))) {
    delete all[k];
  }
  try {
    sessionStorage.setItem(ASK_DRAFTS_KEY, JSON.stringify(all));
  } catch {
    // storage unavailable — the draft then only survives within this mount
  }
}

// A pick row: checkbox (multi) or radio (single) marker + label + description.
function AskOptionButton({
  option,
  picked,
  multi,
  onPick,
}: {
  option: AskOptionView;
  picked: boolean;
  multi: boolean;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onPick}
      aria-pressed={picked}
      className={`flex w-full items-start gap-2 rounded-md border px-2.5 py-2 text-left text-xs transition-colors ${
        picked
          ? 'border-accent bg-accent/10 text-text'
          : 'border-border/60 text-dim hover:border-accent/50 hover:text-text'
      }`}
    >
      <span
        className={`mt-[2px] flex h-3.5 w-3.5 shrink-0 items-center justify-center border ${
          multi ? 'rounded-sm' : 'rounded-full'
        } ${picked ? 'border-accent bg-accent text-accent-text' : 'border-border-strong'}`}
      >
        {picked && <IconCheck className="h-2.5 w-2.5" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block break-words font-medium">{option.label}</span>
        {option.description && (
          <span className="mt-0.5 block break-words text-[11px] leading-snug text-faint">
            {option.description}
          </span>
        )}
      </span>
    </button>
  );
}

// The agent's ask_user questionnaire: every question stacked in one form, each
// with its options (label + description, and the picked option's markdown
// preview beside them), a free-text row so the user can always answer in their
// own words, and one note for the whole ask. Pending it is a form; answered it
// collapses to a summary line (click to expand), matching what a reloaded
// transcript shows, so an answered question doesn't hold the chat open.
function AskBlock({
  questions,
  result,
  failed,
  onAnswer,
}: {
  questions: AskQuestionView[];
  result?: AskResultView;
  /** The ask ended without answers (timed out, canceled). */
  failed?: boolean;
  onAnswer?: (result: AskResultView) => void;
}) {
  const [draft, setDraft] = useState<AskDraft>(
    () => loadAskDraft(questions) ?? emptyAskDraft(questions),
  );
  const answered = result !== undefined;
  const [open, setOpen] = useState(!answered);
  useEffect(() => {
    if (answered) setOpen(false);
  }, [answered]);
  // Keep the draft across remounts while the question is still open, and drop
  // it once the ask ended (answered, or timed out/canceled).
  const signature = askDraftSignature(questions);
  useEffect(() => {
    storeAskDraft(signature, answered || failed ? null : draft);
  }, [signature, answered, failed, draft]);

  const multi = questions.length > 1;
  const askSummary = multi ? `Asked ${questions.length} questions` : 'Asked 1 question';

  const answerOf = (i: number): string => {
    const picks = draft.picks[i] ?? [];
    const text = (draft.texts[i] ?? '').trim();
    return [picks.join(', '), text].filter(Boolean).join(' — ');
  };
  const complete = questions.every((_, i) => answerOf(i) !== '');

  const togglePick = (i: number, label: string) =>
    setDraft((d) => ({
      ...d,
      picks: d.picks.map((p, j) => {
        if (j !== i) return p;
        if (questions[i].multi) {
          return p.includes(label) ? p.filter((x) => x !== label) : [...p, label];
        }
        return p[0] === label ? [] : [label];
      }),
    }));
  const setText = (i: number, v: string) =>
    setDraft((d) => ({ ...d, texts: d.texts.map((t, j) => (j === i ? v : t)) }));

  const submit = () => {
    if (!complete || !onAnswer) return;
    onAnswer({
      answers: questions.map((q, i) => {
        const picks = draft.picks[i] ?? [];
        const text = (draft.texts[i] ?? '').trim();
        return {
          question: q.question,
          answer: answerOf(i),
          ...(picks.length > 0 ? { options: picks } : {}),
          ...(text ? { text } : {}),
        };
      }),
      globalNote: draft.globalNote.trim() || undefined,
    });
  };

  if (answered && !open) {
    const answers = result!.answers.map((r) => r.answer).filter(Boolean);
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex min-h-[26px] w-full items-center gap-1.5 rounded-lg border border-accent/30 bg-surface px-2 py-1 text-left text-dim transition-colors hover:text-text"
      >
        <IconChevronRight className="h-3 w-3 shrink-0" />
        <IconCheck className="h-3 w-3 shrink-0 text-emerald-400" />
        <span className="min-w-0 flex-1 truncate text-[10px] text-faint">
          {answers.length > 0 ? answers.join(' · ') : askSummary}
        </span>
      </button>
    );
  }

  return (
    <div className="rounded-lg border border-accent/50 bg-surface p-3 text-sm">
      {answered ? (
        <>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="mb-1 flex w-full items-center gap-1.5 text-left text-[10px] text-dim transition-colors hover:text-text"
          >
            <IconChevronDown className="h-3 w-3 shrink-0" />
            <IconUser className="h-3 w-3 shrink-0 text-accent" />
            <span className="min-w-0 flex-1 truncate text-faint">{askSummary}</span>
          </button>
          <div className="flex items-start gap-2">
            <IconUser className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
            <div className="min-w-0 flex-1 space-y-2">
              {result!.answers.map((r, i) => (
                <div key={i}>
                  <div className="flex items-start gap-1.5 text-text">
                    {multi && (
                      <span className="mt-0.5 shrink-0 font-mono text-[10px] text-faint">{i + 1}.</span>
                    )}
                    <div className="min-w-0 flex-1">
                      <Markdown text={r.question || questions[i]?.question || ''} />
                    </div>
                  </div>
                  <p className="mt-1 flex items-start gap-1.5 text-xs text-dim">
                    <IconCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                    <span className="min-w-0 flex-1 break-words">{r.answer}</span>
                  </p>
                </div>
              ))}
              {result!.globalNote && (
                <p className="border-t border-border/40 pt-2 text-[11px] leading-snug text-faint">
                  {result!.globalNote}
                </p>
              )}
            </div>
          </div>
        </>
      ) : failed ? (
        <div className="flex items-start gap-2">
          <IconUser className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
          <div className="min-w-0 flex-1 space-y-1 text-text">
            {questions.map((q, i) => (
              <Markdown key={i} text={q.question} />
            ))}
          </div>
        </div>
      ) : (
        <>
          <div className="mb-2 flex items-center gap-1.5 text-[10px] text-dim">
            <IconUser className="h-3 w-3 shrink-0 text-accent" />
            <span className="min-w-0 flex-1 truncate text-faint">
              {multi ? `${questions.length} questions from the agent` : 'The agent needs an answer'}
            </span>
          </div>
          <div className="space-y-4">
            {questions.map((q, i) => {
              const picks = draft.picks[i] ?? [];
              const preview = q.options.find((o) => picks.includes(o.label))?.preview;
              return (
                <div key={i} className="space-y-2">
                  <div className="flex items-start gap-1.5 text-text">
                    {multi && (
                      <span className="mt-0.5 shrink-0 font-mono text-[10px] text-faint">{i + 1}.</span>
                    )}
                    <div className="min-w-0 flex-1">
                      <Markdown text={q.question} />
                      {q.multi && (
                        <span className="text-[10px] text-faint">Select all that apply</span>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                      {q.options.map((o) => (
                        <AskOptionButton
                          key={o.label}
                          option={o}
                          picked={picks.includes(o.label)}
                          multi={q.multi === true}
                          onPick={() => togglePick(i, o.label)}
                        />
                      ))}
                      <Input
                        value={draft.texts[i] ?? ''}
                        onChange={(e) => setText(i, e.target.value)}
                        placeholder={
                          q.options.length > 0 ? '…or type your own answer' : 'Type your answer…'
                        }
                        autoComplete="off"
                      />
                    </div>
                    {preview && (
                      <div className="hidden min-w-0 flex-1 overflow-hidden rounded-md border border-border/60 bg-bg p-2 text-[11px] leading-snug lg:block">
                        <Markdown text={preview} />
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="mt-3 space-y-1 border-t border-border/40 pt-3">
            <div className="text-[10px] text-faint">Anything else for the agent? (optional)</div>
            <Input
              value={draft.globalNote}
              onChange={(e) => setDraft((d) => ({ ...d, globalNote: e.target.value }))}
              placeholder="Add context that applies to the whole set…"
              autoComplete="off"
            />
          </div>
          <div className="mt-3 flex items-center justify-end gap-2">
            {!complete && (
              <span className="text-[10px] text-faint">Answer every question to send</span>
            )}
            <Button
              type="button"
              variant="outline"
              className="h-[42px] px-3 text-xs sm:h-[38px]"
              disabled={!complete}
              onClick={submit}
            >
              Send {multi ? 'answers' : 'answer'}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

// A sub-agent result ends with `[v1-subagent:<conversationId>]`. Split it off
// so the transcript can be fetched on demand and the marker never reaches the
// visible text.
const SUBAGENT_MARKER = /\n*\[v1-subagent:([^\]\s]+)\]\s*$/;
function subagentId(detail: string): { id: string | null; text: string } {
  const m = detail.match(SUBAGENT_MARKER);
  if (!m) return { id: null, text: detail };
  return { id: m[1], text: detail.slice(0, m.index).trimEnd() };
}

// A delegate call's arguments are `{"task": "..."}`; the task is a prompt, so
// show it as prose instead of a JSON envelope.
function delegateTask(detail: string): string | null {
  try {
    const a = JSON.parse(detail) as { task?: unknown };
    return typeof a.task === 'string' ? a.task : null;
  } catch {
    return null;
  }
}

// A sub-agent's tool card. Clicking it opens the child conversation's full
// transcript in a chat-like dialog — the card itself never expands inline.
function DelegateCard({
  task,
  answer,
  running,
  ok,
  onOpen,
}: {
  task: string | null;
  answer?: string;
  running?: boolean;
  ok?: boolean;
  onOpen?: () => void;
}) {
  return (
    <button
      type="button"
      disabled={!onOpen}
      onClick={onOpen}
      className="w-full overflow-hidden rounded-lg border border-accent/30 bg-surface text-left transition-colors enabled:hover:border-accent/60 enabled:hover:bg-surface/80 disabled:cursor-default"
    >
      <div className="flex items-center gap-1.5 border-b border-accent/20 px-2.5 py-1.5 text-[10px] text-faint">
        <IconUsers className="h-3 w-3 shrink-0 text-accent" />
        <span className="font-medium text-text">Sub-agent</span>
        {running ? (
          <Spinner className="ml-auto h-3.5 w-3.5 shrink-0" />
        ) : ok === false ? (
          <IconX className="ml-auto h-3.5 w-3.5 shrink-0 text-red-500" />
        ) : (
          <IconCheck className="ml-auto h-3.5 w-3.5 shrink-0 text-emerald-500" />
        )}
      </div>
      {task && (
        <p className="line-clamp-2 px-2.5 pt-1.5 text-[11px] leading-relaxed text-subtle">{task}</p>
      )}
      {answer && answer.trim() && (
        <p className="line-clamp-4 whitespace-pre-wrap break-words px-2.5 pt-1 text-xs leading-relaxed text-subtle">
          {answer}
        </p>
      )}
      <div className="flex items-center gap-1 px-2.5 pb-2 pt-1.5 text-[10px] text-accent">
        {onOpen ? (
          <>
            <IconChevronRight className="h-3 w-3" />
            View session
          </>
        ) : running ? (
          <span className="text-faint">Preparing session…</span>
        ) : (
          <span className="text-faint">No session recorded</span>
        )}
      </div>
    </button>
  );
}

// A sub-agent's result rendered on its own (its call never arrived, e.g. a
// reconnect) — still a clickable card that opens the transcript.
function DelegateResultBlock({ detail }: { detail: string }) {
  const openDelegate = useContext(DelegateOpenContext);
  const sub = subagentId(detail);
  return (
    <DelegateCard
      task={null}
      answer={sub.text}
      onOpen={sub.id ? () => openDelegate(sub.id as string) : undefined}
    />
  );
}

// The task/instructions sent to a sub-agent, shown at the top of its
// transcript as a tool-style block rather than a user bubble.
function InstructionsBlock({ text }: { text: string }) {
  const [open, setOpen] = useState(true);
  return (
    <div className="w-full overflow-hidden rounded-md border border-accent/30 bg-surface/50 text-[10px]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-[26px] w-full items-center gap-1.5 px-2 py-1 text-left text-dim transition-colors hover:text-text"
      >
        {open ? (
          <IconChevronDown className="h-3 w-3 shrink-0" />
        ) : (
          <IconChevronRight className="h-3 w-3 shrink-0" />
        )}
        <IconUsers className="h-3 w-3 shrink-0 text-accent" />
        <span className="shrink-0 text-text">Instructions</span>
        <span className="min-w-0 flex-1 truncate text-faint">Task sent to the sub-agent</span>
      </button>
      {open && (
        <div className="border-t border-border/80 px-3 py-2 text-[11px] leading-relaxed">
          <Markdown text={text} />
        </div>
      )}
    </div>
  );
}

// Flattens a pi-durable content payload to its text parts.
function delegateText(content: string | DelegateContentPart[]): string {
  if (typeof content === 'string') return content;
  return content
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
    .map((p) => p.text)
    .join('\n');
}

// Turns a sub-agent's durable transcript (pi-durable model messages) into the
// same item shape the main chat renders, so the dialog reuses MessageRow and
// the exact tool/thinking blocks.
function delegateItems(entries: DelegateTranscriptEntry[]): MsgItem[] {
  const out: MsgItem[] = [];
  // The sidecar returns newest-first; the reader wants oldest-first.
  for (const entry of [...entries].reverse()) {
    for (const m of entry.model ?? []) {
      if (m.role === 'user') {
        const text = delegateText(m.content);
        if (!text.trim()) continue;
        out.push({ kind: 'msg', key: entry.id, role: 'user', content: text });
        continue;
      }
      if (m.role === 'assistant') {
        const texts: string[] = [];
        const thoughts: string[] = [];
        const calls: ToolCall[] = [];
        for (const part of m.content) {
          if (part.type === 'text') texts.push(part.text);
          else if (part.type === 'thinking') thoughts.push(part.thinking);
          else if (part.type === 'toolCall') {
            calls.push({ name: part.name, detail: JSON.stringify(part.arguments ?? {}) });
          }
        }
        const item: MsgItem = {
          kind: 'msg',
          key: entry.id,
          role: 'assistant',
          content: texts.join('\n'),
          reasoning: thoughts.join('\n') || undefined,
        };
        if (calls.length > 0) item.toolCalls = calls;
        out.push(item);
        continue;
      }
      if (m.role === 'toolResult') {
        const result: ToolCall = { name: m.toolName, detail: delegateText(m.content) };
        let attached = false;
        for (let i = out.length - 1; i >= 0; i--) {
          const it = out[i];
          if (it.kind === 'msg' && it.role === 'assistant') {
            it.toolResults = [...(it.toolResults ?? []), result];
            attached = true;
            break;
          }
        }
        if (!attached) {
          out.push({
            kind: 'msg',
            key: entry.id,
            role: 'assistant',
            content: '',
            toolResults: [result],
          });
        }
      }
    }
  }
  return out;
}

// A read-only, chat-shaped view of a sub-agent's whole session: the
// instructions it was given, then every user/assistant/tool/thinking block,
// rendered through the same components as the main chat.
function DelegateTranscriptDialog({
  open,
  onClose,
  projectId,
  conversationId,
}: {
  open: boolean;
  onClose: () => void;
  projectId: string;
  conversationId: string | null;
}) {
  const [transcript, setTranscript] = useState<DelegateTranscript | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    if (!open || !conversationId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setTranscript(null);
    api
      .getDelegateMessages(projectId, conversationId)
      .then((t) => {
        if (!cancelled) {
          setTranscript(t);
          countRef.current = t.items.length;
          idleRef.current = 0;
        }
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : 'Could not load the transcript.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, projectId, conversationId, reloadKey]);

  // A sub-agent can be watched while it works, so the transcript refreshes on a
  // timer. It stops once two refreshes in a row add nothing, so a finished
  // delegate settles instead of polling for as long as the dialog is open.
  const countRef = useRef(0);
  const idleRef = useRef(0);
  useEffect(() => {
    if (!open || !conversationId) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      api
        .getDelegateMessages(projectId, conversationId)
        .then((t) => {
          if (cancelled) return;
          if (t.items.length > countRef.current) {
            countRef.current = t.items.length;
            idleRef.current = 0;
            setTranscript(t);
            setError(null);
          } else if (++idleRef.current >= 2) {
            window.clearInterval(timer);
          }
        })
        .catch(() => {
          if (!cancelled) window.clearInterval(timer);
        });
    }, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [open, projectId, conversationId]);

  const items = useMemo(() => (transcript ? delegateItems(transcript.items) : []), [transcript]);
  const firstUserKey = items.find((it) => it.role === 'user')?.key;
  const noop = () => {};

  return (
    <Dialog open={open} onClose={onClose} title="Sub-agent session" wide fixedBody fullScreen>
      <div className="flex flex-col gap-3 pb-2">
        {loading && <div className="py-8 text-center text-sm text-dim">Loading session…</div>}
        {error && (
          <div className="flex flex-col items-center gap-3 py-8 text-center">
            <div className="text-sm text-red-400">{error}</div>
            <Button variant="outline" onClick={() => setReloadKey((k) => k + 1)}>
              Try again
            </Button>
          </div>
        )}
        {!loading && !error && items.length === 0 && (
          <div className="py-8 text-center text-sm text-dim">
            No transcript was recorded for this sub-agent.
          </div>
        )}
        {items.map((it) =>
          it.role === 'user' && it.key === firstUserKey ? (
            <InstructionsBlock key={it.key} text={it.content} />
          ) : (
            <MessageRow
              key={it.key}
              item={it}
              isLast={false}
              streaming={false}
              live={false}
              turnEnd={false}
              validTag={() => false}
              onEdit={noop}
              onRewind={noop}
              onRegenerate={noop}
              onRetrySend={noop}
              onEditStart={noop}
              onImageClick={noop}
              onDiagramClick={noop}
              onFileClick={noop}
              onAskAnswered={noop}
              onOpenBackground={noop}
              currency="USD"
            />
          ),
        )}
      </div>
    </Dialog>
  );
}

function AskResultBlock({ result }: { result: AskResultView }) {
  const { answers } = result;
  return (
    <div className="rounded-lg border border-accent/30 bg-surface p-2.5">
      <div className="mb-1 flex items-center gap-1.5 text-[10px] text-faint">
        <IconUser className="h-3 w-3 shrink-0 text-accent" />
        <span>{answers.length === 1 ? 'Asked 1 question' : `Asked ${answers.length} questions`}</span>
      </div>
      <div className="space-y-1.5">
        {answers.map((a, i) => (
          <div key={i}>
            {a.question && (
              <div className="text-sm text-text">
                <Markdown text={a.question} />
              </div>
            )}
            <p className="flex items-start gap-1.5 text-xs text-dim">
              <IconCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
              <span className="min-w-0 whitespace-pre-wrap break-words">{a.answer}</span>
            </p>
          </div>
        ))}
        {result.globalNote && (
          <p className="border-t border-border/40 pt-1.5 text-[11px] leading-snug text-faint">
            {result.globalNote}
          </p>
        )}
      </div>
    </div>
  );
}

function ToolResultBlock({ name, detail, display: resultDisplay }: ToolCall) {
  const [open, setOpen] = useState(false);
  const display = useToolDisplay(name);
  const Icon = toolIcon(name, display);
  // An ask_user result whose inline question block never rendered (a reconnect,
  // or a result stored without its call) would otherwise show raw JSON. Render
  // the answers the way the question block does instead.
  if (name === 'ask_user') {
    const answered = askResultOf(detail);
    if (answered.answers.length > 0) return <AskResultBlock result={answered} />;
  }
  // A sub-agent result gets a card with its answer and a transcript action,
  // rather than the generic result body with a marker to strip.
  if (name === 'delegate') {
    const sub = subagentId(detail);
    if (sub.id || sub.text) return <DelegateResultBlock detail={detail} />;
  }
  // A tool that supplied a display payload renders it in place of the raw JSON.
  if (resultDisplay !== undefined) return <DisplayBlock display={resultDisplay} />;
  // A call that failed reads as a failure whatever the tool was: a red cross
  // that opens to the reason, rather than a neutral "result" the reader has to
  // open and judge for themselves.
  const err = resultError(detail);
  if (err !== null) {
    return (
      <div className="w-full overflow-hidden rounded-md border border-red-500/30 bg-surface/50 text-[10px]">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          className="flex min-h-[26px] w-full items-center gap-1.5 px-2 py-1 text-left text-dim transition-colors hover:text-text"
        >
          {open ? (
            <IconChevronDown className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <IconChevronRight className="h-3.5 w-3.5 shrink-0" />
          )}
          <Icon className="h-3 w-3 shrink-0 text-faint" />
          <span className="shrink-0 font-mono text-text">{toolLabel(name, display)}</span>
          <IconX className="h-3 w-3 shrink-0 text-red-500" />
        </button>
        {open && (
          <div className="border-t border-red-500/30 px-3 py-2 text-[11px] leading-relaxed text-red-400">
            {err}
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="rounded-md border border-border/80 bg-surface/50 text-[10px]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-[26px] w-full items-center gap-1.5 px-2 py-1 text-left text-dim transition-colors hover:text-text"
      >
        {open ? (
          <IconChevronDown className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <IconChevronRight className="h-3.5 w-3.5 shrink-0" />
        )}
        <Icon className="h-3 w-3 shrink-0 text-faint" />
        <span className="shrink-0 font-mono text-text">{toolLabel(name, display)}</span>
        <span className="text-faint">result</span>
      </button>
      {open && <ToolBody detail={detail} />}
    </div>
  );
}

// FileViewer shows a non-image attachment's contents. Images have
// ImageLightbox; this covers everything else the composer accepts (text, code,
// JSON, CSV), which until now showed only as a filename chip with no way to
// read it.
function FileViewer({ url, name, onClose }: { url: string; name: string; onClose: () => void }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetch(url, { credentials: 'same-origin' })
      .then((res) => {
        if (!res.ok) throw new Error(`Could not load the file (HTTP ${res.status}).`);
        return res.text();
      })
      .then((body) => {
        if (!cancelled) setText(body);
      })
      .catch((e) => {
        if (!cancelled) setError(errMsg(e));
      });
    return () => {
      cancelled = true;
    };
  }, [url]);
  return (
    <Dialog open onClose={onClose} title={name} wide fixedBody>
      {error && <ErrorBox message={error} />}
      {!error && text === null && (
        <div className="flex justify-center py-8">
          <Spinner className="h-5 w-5" />
        </div>
      )}
      {text !== null && (
        <pre className="max-h-[70vh] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-surface p-3 font-mono text-xs text-text">
          {text}
        </pre>
      )}
    </Dialog>
  );
}

// Viewport-fixed overlays sit under the notch / Dynamic Island unless they add
// the safe-area inset themselves, and a child with `position: absolute` ignores
// its parent's padding — these offsets carry the inset on the element.
const SAFE_TOP = 'calc(env(safe-area-inset-top, 0px) + 0.75rem)';
const SAFE_BOTTOM = 'calc(env(safe-area-inset-bottom, 0px) + 0.75rem)';

function ImageLightbox({
  url,
  name,
  onClose,
}: {
  url: string;
  name: string;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div
      // v1-safe-top keeps the close button below the notch / Dynamic Island:
      // this overlay is fixed to the viewport, so it would otherwise sit under
      // the island even though the rest of the UI is inset.
      className="v1-safe-top fixed inset-0 z-50 flex items-center justify-center bg-bg/90 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] backdrop-blur-sm"
      onClick={onClose}
    >
      <Zoomable className="h-full w-full" label="Zoom image" fixedControls>
        <img
          src={url}
          alt={name}
          className="max-h-full max-w-full rounded-lg object-contain shadow-2xl"
          onClick={(e) => e.stopPropagation()}
        />
      </Zoomable>
      <button
        type="button"
        onClick={onClose}
        aria-label="Close image preview"
        // An absolutely positioned child is laid out against the container's
        // padding box, so the container's v1-safe-top padding does NOT move it:
        // the inset has to be added here or the button disappears under the
        // Dynamic Island.
        style={{ top: SAFE_TOP, right: '0.75rem' }}
        className="absolute z-10 inline-flex h-10 w-10 items-center justify-center rounded-lg bg-surface/80 text-dim transition-colors hover:bg-border hover:text-text"
      >
        <IconX className="h-5 w-5" />
      </button>
      <span
        style={{ bottom: SAFE_BOTTOM }}
        className="absolute inset-x-0 mx-auto max-w-[80vw] truncate text-center text-xs text-dim"
      >
        {name}
      </span>
    </div>
  );
}

function EditUserBubble({
  initial,
  onSubmit,
  onCancel,
}: {
  initial: string;
  onSubmit: (text: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) {
      el.focus();
      el.select();
    }
  }, []);
  const submit = () => {
    if (value.trim()) onSubmit(value);
  };
  return (
    <div className="ml-auto flex w-full max-w-[85%] flex-col gap-2">
      <textarea
        ref={ref}
        rows={3}
        value={value}
        autoCorrect="off"
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            submit();
          }
        }}
        className="max-h-60 w-full resize-y rounded-xl border border-border-strong bg-surface px-3.5 py-2 text-sm text-text outline-none transition-colors focus:border-subtle"
      />
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="outline" onClick={submit}>
          Send
        </Button>
      </div>
    </div>
  );
}

function usageAutoRetryStorageKey(errorKey: string): string {
  return `v1-usage-autoretry:${errorKey}`;
}

function readArmedUsageAutoRetry(errorKey: string): number | null {
  try {
    const raw = localStorage.getItem(usageAutoRetryStorageKey(errorKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { resetAt?: unknown };
    return typeof parsed?.resetAt === 'number' && Number.isFinite(parsed.resetAt)
      ? parsed.resetAt
      : null;
  } catch {
    return null;
  }
}

function matchProviderWindowResetAt(
  usage: ProviderUsage | null,
  info: UsageLimitErrorInfo,
): number | null {
  const windows = usage?.windows;
  if (!windows || windows.length === 0) return null;
  const parseResetsAt = (w?: ProviderUsageWindow): number | null => {
    if (!w?.resetsAt) return null;
    const ts = new Date(w.resetsAt).getTime();
    return Number.isFinite(ts) && ts > 0 ? ts : null;
  };
  const kindRe =
    info.windowKind === '5-hour'
      ? /5\s*h|rolling/i
      : info.windowKind === 'weekly'
        ? /week/i
        : info.windowKind === 'monthly'
          ? /month/i
          : info.windowKind === 'daily'
            ? /day/i
            : null;
  if (kindRe) {
    const match = windows.find((w) => kindRe.test(`${w.key} ${w.label}`) && parseResetsAt(w) !== null);
    const ts = parseResetsAt(match);
    if (ts !== null) return ts;
  }
  const exhausted = windows.find(
    (w) => (w.percent >= 100 || w.status === 'exhausted') && parseResetsAt(w) !== null,
  );
  return parseResetsAt(exhausted);
}

function ErrorMessageCard({
  item,
  streaming,
  canContinue,
  retryText,
  onRegenerate,
  onRetrySend,
}: {
  item: MsgItem;
  streaming: boolean;
  canContinue: boolean;
  retryText?: string;
  onRegenerate: () => void;
  onRetrySend: (text: string) => void;
}) {
  const providerUsage = useContext(ProviderUsageContext);
  const baseTimeRef = useRef<number>(item.sentAt ?? Date.now());
  if (typeof item.sentAt === 'number' && item.sentAt > 0) {
    baseTimeRef.current = item.sentAt;
  }
  const usageWall = useMemo(
    () => parseUsageLimitError(item.content, baseTimeRef.current),
    [item.content, item.sentAt],
  );
  const [armedResetAt, setArmedResetAt] = useState<number | null>(() =>
    readArmedUsageAutoRetry(item.key),
  );
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setArmedResetAt(readArmedUsageAutoRetry(item.key));
  }, [item.key]);

  const targetResetAt = useMemo(() => {
    if (!usageWall) return null;
    const providerResetAt = matchProviderWindowResetAt(providerUsage, usageWall);
    if (providerResetAt !== null) return providerResetAt + 5000;
    return usageWall.resetAt !== null ? usageWall.resetAt + 5000 : null;
  }, [usageWall, providerUsage]);

  useEffect(() => {
    if (!usageWall) return;
    const intervalMs = armedResetAt !== null ? 1000 : 15000;
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [usageWall, armedResetAt]);

  const clearArmed = useCallback(() => {
    setArmedResetAt(null);
    lsRemove(usageAutoRetryStorageKey(item.key));
  }, [item.key]);

  useEffect(() => {
    if (armedResetAt === null || streaming) return;
    if (now < armedResetAt) return;
    clearArmed();
    onRegenerate();
  }, [armedResetAt, now, streaming, clearArmed, onRegenerate]);

  const toggleAutoRetry = useCallback(() => {
    if (armedResetAt !== null) {
      clearArmed();
      return;
    }
    const resetAt = targetResetAt ?? Date.now() + 60_000;
    if (resetAt <= Date.now()) {
      clearArmed();
      onRegenerate();
      return;
    }
    setNow(Date.now());
    setArmedResetAt(resetAt);
    lsSet(usageAutoRetryStorageKey(item.key), JSON.stringify({ resetAt }));
  }, [armedResetAt, targetResetAt, clearArmed, onRegenerate]);

  const activeResetAt = armedResetAt ?? targetResetAt;
  const remainingMs = activeResetAt !== null ? Math.max(0, activeResetAt - now) : null;
  const countdown = remainingMs !== null && remainingMs > 0 ? formatUsageResetCountdown(remainingMs) : null;

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5">
      <div className="flex items-start gap-2">
        <IconX className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
        <div className="min-w-0 flex-1 whitespace-pre-wrap break-words text-sm leading-relaxed text-red-300">
          {usageWall ? usageWall.cleanMessage : item.content}
        </div>
      </div>
      {!streaming && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {usageWall && (
            <button
              type="button"
              onClick={toggleAutoRetry}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                armedResetAt !== null
                  ? 'border-amber-400/50 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25'
                  : 'border-red-400/35 bg-red-500/15 text-red-200 hover:bg-red-500/25'
              }`}
              title={
                armedResetAt !== null
                  ? 'Click to cancel scheduled auto-retry'
                  : 'Automatically retry this turn when the usage window resets'
              }
            >
              <IconRefresh className={`h-3 w-3 ${armedResetAt !== null ? 'animate-spin' : ''}`} />
              {armedResetAt !== null
                ? `Auto-retry in ${countdown ?? 'now'} · Cancel`
                : countdown
                  ? `Auto-retry when usage resets (${countdown})`
                  : 'Auto-retry when usage resets'}
            </button>
          )}
          {canContinue ? (
            // The run died mid-reply and its partial answer was persisted, so
            // the useful action is to carry on from it rather than start the
            // turn over. The server folds the partial and the continuation into
            // one message once it succeeds.
            <button
              type="button"
              onClick={() => {
                clearArmed();
                onRegenerate();
              }}
              className="text-xs font-medium text-red-300 underline-offset-2 transition-colors hover:text-red-200 hover:underline"
              title="Continue the reply that was cut off"
            >
              Continue
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => {
                  clearArmed();
                  onRegenerate();
                }}
                className="text-xs font-medium text-red-300 underline-offset-2 transition-colors hover:text-red-200 hover:underline"
              >
                Try again
              </button>
              {retryText ? (
                <button
                  type="button"
                  onClick={() => {
                    clearArmed();
                    onRetrySend(retryText);
                  }}
                  className="ml-1 text-xs font-medium text-red-300 underline-offset-2 transition-colors hover:text-red-200 hover:underline"
                  title="Send this message again"
                >
                  Send this message again
                </button>
              ) : null}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function CopyTurnSummaryButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(t);
  }, [copied]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      // Fallback for browsers without the async clipboard API.
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        setCopied(true);
      } catch {
        // ignore
      }
      ta.remove();
    }
  };
  return (
    <button
      type="button"
      onClick={() => void copy()}
      aria-label="Copy turn summary"
      title={copied ? 'Copied' : 'Copy turn summary'}
      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-dim transition-colors hover:bg-border hover:text-text"
    >
      {copied ? <IconCheck className="h-3.5 w-3.5 text-emerald-500" /> : <IconCopy className="h-3.5 w-3.5" />}
    </button>
  );
}

const MessageRow = memo(function MessageRow({
  item,
  isLast,
  streaming,
  live,
  turnEnd,
  validTag,
  resolveImage,
  onEdit,
  onRewind,
  onRegenerate,
  onRetrySend,
  retryText,
  canContinue,
  onEditStart,
  onImageClick,
  onDiagramClick,
  onFileClick,
  onAskAnswered,
  onOpenBackground,
  currency,
}: {
  item: Item;
  isLast: boolean;
  streaming: boolean;
  /** The transcript's active turn is still running (see CollapsedTools). */
  live: boolean;
  turnEnd: boolean;
  validTag: (tag: string) => boolean;
  resolveImage?: (src: string) => string | null;
  onEdit: (key: string, text: string) => void;
  onRewind: (key: string, text: string) => void;
  onRegenerate: () => void;
  onRetrySend: (text: string) => void;
  /** The reader's own last message, offered for a re-send after a failure. */
  retryText?: string;
  /** True when the error followed a partial reply, so retrying continues it. */
  canContinue?: boolean;
  onEditStart: (key: string, editing: boolean) => void;
  onImageClick: (url: string, name: string) => void;
  /** Open a ```mermaid diagram the reply drew (its SVG markup and source). */
  onDiagramClick: (svg: string, code: string) => void;
  onFileClick: (url: string, name: string) => void;
  onAskAnswered: (result: AskResultView) => void;
  /** Open a finished background task's full output in the tasks modal. */
  onOpenBackground: (text: string) => void;
  currency: string;
}) {
  if (item.kind === 'tool') {
    // While it runs the row is the call itself — the command, the path — with a
    // spinner. Once the result lands it renders through the same paired blocks
    // the reloaded transcript uses (command output, edit diff, failure reason),
    // so what you see during the turn matches what you see after a reload.
    if (item.running) return <ToolRow item={item} />;
    // A pure success ack is dropped so the live card matches the reloaded one
    // (the nice preview alone, no JSON envelope underneath).
    const liveResults = isNoiseResult(item.detail)
      ? []
      : [
          {
            name: item.name,
            detail: item.detail,
            display: item.display,
            attachments: item.attachments,
          },
        ];
    return (
      <ToolBlocks
        calls={[
          {
            name: item.name,
            detail: item.call ?? item.detail,
            attachments: item.attachments,
          },
        ]}
        results={liveResults}
      />
    );
  }
  if (item.kind === 'ask') {
    return (
      <AskBlock
        questions={item.questions}
        result={item.result}
        failed={item.failed}
        onAnswer={onAskAnswered}
      />
    );
  }
  if (item.notice) {
    return <NoticeBlock text={item.content} />;
  }
  if (item.role === 'user') {
    // Background job results are not the user speaking — render them on the
    // left with a branded "Recived bg task" header instead of a user bubble.
    if (item.background) {
      return <BackgroundResultRow text={item.content} onOpen={onOpenBackground} />;
    }
    if (item.injected) {
      return (
        <AgentInjectedRow
          text={item.content}
          attachments={item.attachments}
          sentAt={item.sentAt}
          onImageClick={onImageClick}
          onFileClick={onFileClick}
        />
      );
    }
    // A steered message joined a run already in flight, so it is shown the way
    // the queue shows one — an accent-bordered row rather than a normal user
    // bubble — and it offers no Edit or Rewind, because there is no turn here to
    // edit or rewind to.
    if (item.steered) {
      return (
        <div className="ml-auto flex w-full max-w-[85%] flex-col items-end gap-1">
          <div className="w-full rounded-lg border border-accent/40 bg-surface px-3 py-2 text-sm">
            <div className="mb-1 flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-wider text-accent">
              <IconSend className="h-3 w-3" /> Steered
            </div>
            <div className="whitespace-pre-wrap break-words text-dim">
              <TaggedText text={item.content} valid={validTag} />
            </div>
            {item.attachments && item.attachments.length > 0 && (
              <div className="mt-1.5 flex flex-wrap justify-end gap-1.5">
                {item.attachments.map((a, i) =>
                  a.kind === 'image' && a.url ? (
                    <button
                      key={i}
                      type="button"
                      onClick={() => onImageClick(a.url as string, a.name)}
                      title={`View ${a.name}`}
                      className="overflow-hidden rounded-lg border border-accent/30 transition-opacity hover:opacity-80"
                    >
                      <img src={a.url} alt={a.name} loading="lazy" className="h-24 w-24 object-cover" />
                    </button>
                  ) : (
                    <button
                      key={i}
                      type="button"
                      onClick={() => a.url && onFileClick(a.url, a.name)}
                      disabled={!a.url}
                      title={a.url ? `View ${a.name}` : a.name}
                      className="flex items-center gap-1 rounded-md bg-bg px-1.5 py-0.5 text-[10px] text-dim transition-colors enabled:hover:text-text disabled:cursor-default"
                    >
                      <IconPaperclip className="h-3 w-3 shrink-0 text-faint" />
                      <span className="max-w-[140px] truncate">{a.name}</span>
                    </button>
                  ),
                )}
              </div>
            )}
          </div>
          {item.sentAt && (
            <div className="pr-1 text-[10px] text-faint">{formatTime(item.sentAt)}</div>
          )}
        </div>
      );
    }
    if (item.editing) {
      return (
        <EditUserBubble
          initial={item.content}
          onSubmit={(text) => onEdit(item.key, text)}
          onCancel={() => onEditStart(item.key, false)}
        />
      );
    }
    // A message that is only files has no text: rendering the (empty) text
    // block anyway left a blank line and a pill that read like a missing
    // message. Drop it and let the chips carry the bubble.
    const hasText = item.content.trim().length > 0;
    return (
      <div className="ml-auto flex max-w-[85%] flex-col items-end gap-1">
        <div
          className={
            hasText
              ? 'w-full rounded-2xl bg-border px-3.5 py-2 text-sm text-text'
              : 'rounded-2xl bg-border px-2 py-2 text-sm text-text'
          }
        >
          {hasText && (
            <div className="whitespace-pre-wrap break-words"><TaggedText text={item.content} valid={validTag} /></div>
          )}
          {item.attachments && item.attachments.length > 0 && (
            <div className={`flex flex-wrap justify-end gap-1.5 ${hasText ? 'mt-1.5' : ''}`}>
              {item.attachments.map((a, i) =>
                a.kind === 'image' && a.url ? (
                  <button
                    key={i}
                    type="button"
                    onClick={() => onImageClick(a.url as string, a.name)}
                    title={`View ${a.name}`}
                    className="overflow-hidden rounded-lg border border-border-strong/60 transition-opacity hover:opacity-80"
                  >
                    <img src={a.url} alt={a.name} loading="lazy" className="h-28 w-28 object-cover" />
                  </button>
                ) : (
                  <button
                    key={i}
                    type="button"
                    onClick={() => a.url && onFileClick(a.url, a.name)}
                    disabled={!a.url}
                    title={a.url ? `View ${a.name}` : a.name}
                    className="flex items-center gap-1 rounded-md bg-surface px-1.5 py-0.5 text-[10px] text-dim transition-colors enabled:hover:text-text disabled:cursor-default"
                  >
                    <IconPaperclip className="h-3 w-3 shrink-0 text-faint" />
                    <span className="max-w-[140px] truncate">{a.name}</span>
                  </button>
                ),
              )}
            </div>
          )}
        </div>
        {persisted(item.key) && !streaming ? (
          <div className="flex items-center gap-2 pr-1">
            {item.sentAt && (
              <span className="text-[10px] text-faint">{formatTime(item.sentAt)}</span>
            )}
            <button
              type="button"
              onClick={() => onEditStart(item.key, true)}
              className="text-[11px] text-faint transition-colors hover:text-text"
            >
              Edit
            </button>
            {!isLast && (
              <button
                type="button"
                onClick={() => void onRewind(item.key, item.content)}
                title="Rewind to here (delete everything after)"
                className="text-[11px] text-faint transition-colors hover:text-text"
              >
                Rewind
              </button>
            )}
          </div>
        ) : (
          item.sentAt && <div className="pr-1 text-[10px] text-faint">{formatTime(item.sentAt)}</div>
        )}
      </div>
    );
  }
  if (item.role === 'error') {
    return (
      <ErrorMessageCard
        item={item}
        streaming={streaming}
        canContinue={Boolean(canContinue)}
        retryText={retryText}
        onRegenerate={onRegenerate}
        onRetrySend={onRetrySend}
      />
    );
  }
  // The ask joins the tool collapse like everything else, but stays open
  // while the question is unanswered so it can always be answered.
  const d = collapseData(item);
  const { calls, results, ask, askCount } = d;
  const hasTools = calls.length + results.length > 0 || askCount > 0;
  const collapseTools = getToolCallsCollapsed();
  return (
    <div
      className={`flex min-w-0 flex-col gap-1.5 ${item.stale ? 'opacity-45' : ''}`}
    >
      {collapseTools && hasTools ? (
        <CollapsedTools
          d={d}
          streaming={item.streaming ?? false}
          holdOpen={live}
          onAskAnswered={onAskAnswered}
        />
      ) : (
        <>
          {item.reasoning && (
            <ReasoningBlock
              text={item.reasoning}
              autoOpen={(item.streaming ?? false) && !item.reasoningCollapsed}
              skipAutoCollapse={item.reasoningCollapsed === true}
            />
          )}
          {hasTools && (
            <ToolBlocks calls={calls} results={results} />
          )}
          {ask && (
            <AskBlock
              questions={ask.questions}
              result={ask.result}
              failed={ask.failed}
              onAnswer={onAskAnswered}
            />
          )}
        </>
      )}
      {item.content && (
        <div className="min-w-0">
          <Markdown
            text={item.content}
            streaming={item.streaming}
            validTag={validTag}
            resolveImage={resolveImage}
            onImageClick={onImageClick}
            onDiagramClick={onDiagramClick}
          />
        </div>
      )}
      {turnEnd && item.usage && !item.streaming && (
        <div className="text-[10px] text-faint">
          {item.usage.input.toLocaleString()} in · {item.usage.output.toLocaleString()} out
          {/* A missing or zero cost means the provider reported nothing to bill,
              so "$0.00" would be noise on every free or unpriced round. */}
          {item.usage.cost ? ` · ${formatCost(item.usage.cost, currency)}` : ''}
          {cachedShare(item.usage) != null ? ` · ${cachedShare(item.usage)}% cached` : ''}
          {item.usage.model ? ` · ${item.usage.model}` : ''}
          {item.elapsedMs != null ? ` · ${formatElapsed(item.elapsedMs)}` : ''}
          {item.sentAt ? ` · ${formatTime(item.sentAt)}` : ''}
        </div>
      )}
      {persisted(item.key) && !streaming && isLast && (
        <div className="flex gap-1">
          {item.content && <CopyTurnSummaryButton text={item.content} />}
          <button
            type="button"
            onClick={onRegenerate}
            aria-label="Regenerate response"
            title="Retry with the same prompt"
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-dim transition-colors hover:bg-border hover:text-text"
          >
            <IconRefresh className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
});

export default function ChatPane({
  projectId,
  projectName,
  onPreviewRestart,
  onMemories,
  onProjectRename,
  onSessionName,
  llmReady,
  sessionsOpen,
  onSessionsOpenChange,
  initialPrompt,
  initialProviderId,
  initialModel,
  initialThinking,
}: {
  projectId: string;
  projectName: string;
  onPreviewRestart: () => void;
  onMemories?: (mems: Memory[]) => void;
  /** The agent renamed the project (set_project_name). */
  onProjectRename?: (name: string) => void;
  /** Reports the active session's name so the header can show it. */
  onSessionName?: (name: string) => void;
  /** null while the LLM configuration is still loading. */
  llmReady: boolean | null;
  /** Session switcher open state, lifted from ChatPane so the project title
   * in ChatPanel can open the same modal. */
  sessionsOpen: boolean;
  onSessionsOpenChange: (open: boolean) => void;
  /** Description from the New project dialog — auto-sent once, when ready. */
  initialPrompt?: string;
  /** Optional model selection from the New project dialog, used when the
   * project has no persisted selection yet. */
  initialProviderId?: string;
  initialModel?: string;
  initialThinking?: string;
}) {
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  // The "loading" placeholder is delayed: a cached transcript paints within a
  // frame or two, and flashing a skeleton for that long looks like a glitch. The
  // delay is deliberately long — a normal load never reaches it, so the shape
  // only appears when a chat is genuinely taking seconds (cold, slow link).
  const showSkeleton = useDelayedTrue(loading && items.length === 0, 1500);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [suggestionIndex, setSuggestionIndex] = useState(0);
  const [plusOpen, setPlusOpen] = useState(false);
  const [streaming, setStreaming] = useState(false);
  // True while an interrupted turn is being re-run in the background after a
  // lost connection (the persisted history is shown instantly meanwhile).
  const [resuming, setResuming] = useState(false);
  // True while watching a generation that is still running server-side (the
  // viewer left mid-run and came back — the run survives the disconnect).
  // True while a generation is running server-side (seen from this client).
  const [runActive, setRunActive] = useState(false);
  // Bumped when a run is live but nothing is streaming it. The watch effect's
  // dependencies are otherwise unchanged, so a watch that dropped — a suspended
  // app kills the connection silently — would never be re-attached and the chat
  // would sit on "Generation still running…" until it was remounted.
  const [watchTick, setWatchTick] = useState(0);
  // Set when the app becomes visible again. The transcript is re-checked on that
  // tick even though no tick ever saw the run start — see the status poll below.
  const returnedRef = useRef(false);
  // Context fill (tokens used vs budget) for the ring button + popup. The
  // ring only renders once a definitive value is in — a spinner shows while
  // the model-specific budget is still loading, so it never jumps between
  // provisional sizes.
  const [ctx, setCtx] = useState<ContextUsage | null>(null);
  const [ctxLoading, setCtxLoading] = useState(true);
  const ctxReqRef = useRef(0);
  const [ctxOpen, setCtxOpen] = useState(false);
  const [ctxCompacting, setCtxCompacting] = useState(false);
  // The provider's own plan usage (5 hour / weekly / monthly windows) for the
  // rings button. `supported: false` disables the button: the current model's
  // provider publishes no allowance, so there is nothing to draw.
  const [usage, setUsage] = useState<ProviderUsage | null>(null);
  const [usageLoading, setUsageLoading] = useState(true);
  const usageReqRef = useRef(0);
  const [usageOpen, setUsageOpen] = useState(false);
  // Composer button layout (Settings → Appearance → Composer buttons). The
  // layout is account-scoped, so it also has to land when the saved copy arrives
  // or another device changes it — the appearance subscription is what re-reads
  // it, the same way the tab bar does.
  const [composerLayout, setComposerLayout] = useState(getComposerButtonLayout);
  useEffect(() => subscribeAppearance(() => setComposerLayout(getComposerButtonLayout())), []);
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  // Any chip still moving keeps Send disabled: sending now would carry that
  // file inline through the turn request, which is the slow path the early
  // upload exists to avoid.
  const uploading = attachments.some((a) => !a.uploadId && !a.uploadError);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [model, setModel] = useState('');
  const [thinking, setThinking] = useState('');
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [defaultThinking, setDefaultThinking] = useState('');
  const [providerId, setProviderId] = useState(''); // '' = custom (no saved provider)
  const [providers, setProviders] = useState<SavedProvider[]>([]);
  const [catalog, setCatalog] = useState<Provider[]>([]);
  // The account's configured models (id + display name), so a model the
  // catalog does not know still shows a readable name instead of a raw id.
  const [settingsModels, setSettingsModels] = useState<ProviderModel[]>([]);
  // Set once the persisted model's provider has been resolved from the catalog
  // after load, so a later provider switch by the user is not undone.
  const providerResolvedRef = useRef(false);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [todosOpen, setTodosOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [toolsTab, setToolsTab] = useState<ToolsTab>('mcp');
  const openTools = (tab: ToolsTab) => {
    setToolsTab(tab);
    setToolsOpen(true);
  };
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const isDesktop = useMediaQuery('(min-width: 768px)');
  // Mobile-only: the composer can cover the chat pane for long messages.
  const [expanded, setExpanded] = useState(false);
  const [lightbox, setLightbox] = useState<{ url: string; name: string } | null>(null);
  // A mermaid diagram the reply drew, opened full size (the diagram dialog
  // exports it as SVG or a 3x PNG).
  const [diagram, setDiagram] = useState<{ svg: string; code: string } | null>(null);
  // Non-image attachment opened for reading (the lightbox handles images).
  const [fileView, setFileView] = useState<{ url: string; name: string } | null>(null);
  // Background tasks modal: the running list, or one finished job's output.
  const [bgTasksOpen, setBgTasksOpen] = useState(false);
  const [bgTaskOutput, setBgTaskOutput] = useState<{ title: string; text: string } | null>(null);
  // Sub-agent transcript opened from a delegate tool result.
  const [delegateConv, setDelegateConv] = useState<string | null>(null);
  const track = TRACK_DEFAULTS;
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('ask');
  const [rewindApproval, setRewindApproval] = useState(false);
  const [permPrompt, setPermPrompt] = useState<{
    requestId: string;
    tool: string;
    detail: string;
  } | null>(null);
  const [askPrompt, setAskPrompt] = useState<{
    requestId: string;
    questions: AskQuestionView[];
  } | null>(null);
  // Messages sent while a run is active, in processing order. They become
  // follow-up turns when the run finishes; the steer button injects one into
  // the current run immediately.
  const [queued, setQueued] = useState<{
    id: string;
    text: string;
    position?: number;
    estimatedWaitSeconds?: number;
    attachments?: ChatAttachmentMeta[];
  }[]>([]);
  // The status tick resumes a stranded queue, but it must read the newest
  // queue without depending on it (a dep would re-create the poll every time
  // the queue changes).
  const queuedRef = useRef(queued);
  const resumeRef = useRef(false);
  const resumeTriesRef = useRef(0);
  // Messages steered into the current run, waiting to be injected at the next
  // round boundary.
  const [steering, setSteering] = useState<{ id: string; text: string; attachments?: ChatAttachmentMeta[] }[]>([]);
  const steeringRef = useRef<{ id: string; text: string; attachments?: ChatAttachmentMeta[] }[]>([]);
  useEffect(() => {
    steeringRef.current = steering;
  }, [steering]);
  const [queueEditId, setQueueEditId] = useState<string | null>(null);
  const [queueEditText, setQueueEditText] = useState('');
  const queueEditIdRef = useRef<string | null>(null);
  const queueEditSavingRef = useRef<string | null>(null);
  const queueHoldRef = useRef<Promise<void>>(Promise.resolve());
  const watchRef = useRef<AbortController | null>(null);
  // The run's direct SSE stream, open as long as the POST /chat response is —
  // which outlives `streaming`: queued follow-up turns keep the same stream
  // alive across done events. The status poll must not attach a watch while
  // this is open: a hub with two live consumers delivers the same events to
  // both, so tool cards and assistant rows appeared twice on screen.
  const mainStreamRef = useRef(false);
  // When the last quiet refetch landed while a run was live but unattached (see
  // the status poll's stale-stream fallback).
  const quietAtRef = useRef(0);
  // Set once the transport proves it buffers the response body (see
  // BufferedStreamError): the chat is then driven by the status poll, and a watch
  // attach — which would sit silent the same way — is skipped until a turn ends.
  const bufferedRef = useRef(false);
  // Mirrors of streaming/handleEvent for effects that must react to state
  // changes without re-running on them.
  const streamingRef = useRef(false);
  const handleEventRef = useRef<(ev: ChatEvent) => void>(() => {});
  useEffect(() => {
    streamingRef.current = streaming;
  }, [streaming]);
  // A run that is active but not attached (poll mode, a suspended tab, a
  // buffered stream). The transcript refetch must not turn its committed rounds
  // into a "turn finished" alert: the run is still going.
  const runActiveRef = useRef(false);
  useEffect(() => {
    runActiveRef.current = runActive;
  }, [runActive]);
  // The active chat session ('' until the session list loads).
  const [sessionId, setSessionId] = useState('');
  // Latest session id for event handlers (handleEvent is memoized without
  // sessionId in its deps — the ref keeps it current without re-subscribing).
  const sessionIdRef = useRef('');
  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [creatingSession, setCreatingSession] = useState(false);
  const navigate = useNavigate();

  // Report the active session name up to the header (project title + session
  // subtitle click to switch).
  // Leaving a chat we started but never used removes it, so an accidental tap on
  // "New session" does not leave an empty row in the list. The cleanup captures
  // this effect's session, so switching sessions releases the one being left.
  useEffect(() => {
    const id = sessionId;
    return () => {
      void releaseUnusedSession(projectId, id);
    };
  }, [projectId, sessionId]);

  // The active session's name, for notification titles: a turn that finishes in
  // "Fix the login bug" should say so rather than naming the whole project.
  const sessionNameRef = useRef('');
  useEffect(() => {
    const s = sessions.find((x) => x.id === sessionId);
    sessionNameRef.current = s?.name ?? '';
    onSessionName?.(s?.name ?? '');
  }, [sessions, sessionId, onSessionName]);

  // Composer drafts persist per project+session so typed text survives app
  // restarts and session switches.
  const draftKey = sessionId ? `v1-chat-draft:${projectId}:${sessionId}` : '';
  const prevDraftKey = useRef('');
  useEffect(() => {
    setInput(draftKey ? (localStorage.getItem(draftKey) ?? '') : '');
  }, [draftKey]);
  useEffect(() => {
    if (!draftKey) return;
    if (prevDraftKey.current !== draftKey) {
      // Just switched sessions — the restore above applied the saved draft;
      // don't write the previous session's text into this key.
      prevDraftKey.current = draftKey;
      return;
    }
    if (input) lsSet(draftKey, input);
    else lsRemove(draftKey);
  }, [draftKey, input]);

  const itemsRef = useRef<Item[]>([]);
  const counterRef = useRef(0);
  // True once the running turn has emitted anything at all: proof the server
  // recorded the message, so a failure must not hand it back to the composer.
  const turnAliveRef = useRef(false);
  const assistantKeyRef = useRef<string | null>(null);
  // Best guess at the session this pane is about to show, read on the very first
  // render: the deep link, else the last thread used in this project. The session
  // list confirms it a moment later, but seeding from it means the cached
  // transcript is already painted on the first frame instead of a blank pane.
  const initialGuessRef = useRef<string | null>(null);
  if (initialGuessRef.current === null) {
    let guess = '';
    try {
      guess =
        new URLSearchParams(window.location.search).get('session') ||
        localStorage.getItem(sessionStorageKey(projectId)) ||
        '';
    } catch {
      // storage or URL unavailable — start empty
    }
    initialGuessRef.current = guess;
  }
  // Monotonic guard so a slow load() for an older session can't overwrite the
  // transcript after a switch; every load bumps it and stale results are dropped.
  const loadSeqRef = useRef(0);
  // Whether older pages are left on the server, and a guard so two scroll
  // events cannot fetch the same page twice.
  const [hasOlder, setHasOlderState] = useState(false);
  // Mirrored in a ref so the loaders can read it without re-creating
  // themselves on every change.
  const hasOlderRef = useRef(false);
  const setHasOlder = (v: boolean) => {
    hasOlderRef.current = v;
    setHasOlderState(v);
  };
  const loadingOlderRef = useRef(false);
  // Newest persisted message id this transcript already shows, per session. The
  // status poll compares it with the server's before deciding to reload, so a
  // return from the background only refetches when the run actually wrote
  // something we do not have.
  const transcriptMarkRef = useRef<{ session: string; id: number }>({ session: '', id: 0 });
  // Which session the rows currently in state belong to, so a switch can be
  // handled before the browser paints.
  const itemsSessionRef = useRef('');
  // What the pre-paint seed painted, so a following load() that resolves to the
  // same cached transcript does not hand React an equal-but-new list.
  const seededRef = useRef<{ session: string; newest: number } | null>(null);
  // Key of the last turn we notified about (persisted per project+session so
  // a reload does not re-notify for runs already seen).
  const notifiedKey = `v1.notified.${projectId}.${sessionId}`;
  const lastNotifiedRef = useRef<string | null>(null);
  useEffect(() => {
    try {
      lastNotifiedRef.current = localStorage.getItem(notifiedKey);
    } catch {}
  }, [notifiedKey]);
  const toolStackRef = useRef<Record<string, string[]>>({});
  // Frames left in the watch connection's replay (see replay_count above).
  // Reaching 0 is the cue to converge with the store; a main-stream
  // connection never receives the marker, so it stays 0 there.
  const replayLeftRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  // A queue request can win the start race just as the previous stream ends.
  // Replacing that stream must not let its late rejection clean up the new one.
  const runIDRef = useRef(0);
  // When the current turn started — for the elapsed time shown with usage.
  const turnStartRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  // The transcript's own content box, observed so a change in its height that
  // does not change the row list still moves the pin (see below).
  const contentRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const echoRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // File and enabled-skill lists power the @/# autocomplete and tag
  // validation (only real files/skills get pill-highlighted). Loaded eagerly;
  // files refresh after each agent run since runs create/edit files.
  const [fileList, setFileList] = useState<string[]>([]);
  const [skillList, setSkillList] = useState<{ name: string; hint: string }[]>([]);
  const [currency, setCurrency] = useState('USD');
  // Debug HUD flag (Settings → Appearance) also gates the diagnostics export.
  const [debugEnabled] = useState(() => getDebugHud());
  const restartRef = useRef(onPreviewRestart);
  restartRef.current = onPreviewRestart;
  const onMemoriesRef = useRef(onMemories);
  onMemoriesRef.current = onMemories;

  const openLightbox = useCallback((url: string, name: string) => setLightbox({ url, name }), []);
  const openDiagram = useCallback((svg: string, code: string) => setDiagram({ svg, code }), []);
  const openFile = useCallback((url: string, name: string) => setFileView({ url, name }), []);
  const openBackgroundOutput = useCallback((text: string) => {
    setBgTaskOutput({ title: 'Background task', text });
    setBgTasksOpen(true);
  }, []);
  const openBackgroundTasks = useCallback(() => {
    setBgTaskOutput(null);
    setBgTasksOpen(true);
  }, []);
  const openDelegate = useCallback((conversationId: string) => setDelegateConv(conversationId), []);

  const update = useCallback((fn: (prev: Item[]) => Item[]) => {
    itemsRef.current = fn(itemsRef.current);
    setItems(itemsRef.current);
  }, []);

  // Sending anything after a failure means the user read the error and moved
  // on, so the error stops being part of the conversation: the row is dropped
  // here and on the server (the transcript is persisted, so a reload would
  // otherwise put it straight back and every later turn would sit under a red
  // box that no longer describes the chat).
  // Counts dismissals, so a fetch that was already in flight when the user
  // dismissed an error cannot put it back on screen.
  const errorsClearedRef = useRef(0);
  const clearErrors = useCallback(() => {
    if (!itemsRef.current.some((it) => it.kind === 'msg' && it.role === 'error')) return;
    errorsClearedRef.current++;
    update((prev) => prev.filter((it) => !(it.kind === 'msg' && it.role === 'error')));
    // The transcript is cached per session as well, so the failure row has to
    // leave the stored copy too — otherwise reopening the chat paints it back.
    writeChatCache(projectId, sessionId, itemsRef.current, !hasOlderRef.current);
    setLoadError(null); // a stale load banner is the same kind of leftover
    void api.clearChatErrors(projectId, sessionId).catch(() => {});
  }, [update, projectId, sessionId]);

  // Streaming text and reasoning arrive token by token. Applying each one
  // re-rendered the transcript, so a keystroke landed in a busy frame and the
  // composer stuttered while the model was thinking. Tokens are buffered and
  // applied on a timer instead — and not once per frame: a reasoning model
  // emits hundreds of tokens a second, and repainting the transcript 60 times
  // for them is what made typing lag. Nothing the reader can perceive is lost
  // at 14 updates a second, and the frame is left free for the keystroke.
  const streamBufRef = useRef<{
    text: Map<string, { append: string; replace: string | null }>;
    reasoning: Map<string, { append: string; replace: string | null }>;
    timer: number | null;
  }>({ text: new Map(), reasoning: new Map(), timer: null });
  // When the buffer was last applied, so a burst of tokens cannot schedule a
  // flush for every token.
  const lastFlushRef = useRef(0);

  const flushStream = useCallback(() => {
    const buf = streamBufRef.current;
    if (buf.timer != null) {
      window.clearTimeout(buf.timer);
      buf.timer = null;
    }
    lastFlushRef.current = performance.now();
    if (buf.text.size === 0 && buf.reasoning.size === 0) return;
    const text = buf.text;
    const reasoning = buf.reasoning;
    buf.text = new Map();
    buf.reasoning = new Map();
    update((prev) =>
      prev.map((it) => {
        if (it.kind !== 'msg' || it.role !== 'assistant') return it;
        const t = text.get(it.key);
        const r = reasoning.get(it.key);
        if (!t && !r) return it;
        const next = { ...it };
        if (t) next.content = t.replace != null ? t.replace : next.content + t.append;
        if (r) next.reasoning = r.replace != null ? r.replace : (next.reasoning ?? '') + r.append;
        return next;
      }),
    );
  }, [update]);

  const queueStream = useCallback(
    (field: 'text' | 'reasoning', key: string, chunk: string, replace?: boolean) => {
      const buf = streamBufRef.current;
      const map = buf[field];
      if (replace) map.set(key, { append: '', replace: chunk });
      else {
        const cur = map.get(key);
        if (cur) cur.append += chunk;
        else map.set(key, { append: chunk, replace: null });
      }
      if (buf.timer == null) {
        // First token of a burst: apply it as soon as the last flush is far
        // enough behind, then let the rest ride the same cadence.
        const wait = Math.max(0, STREAM_FLUSH_MS - (performance.now() - lastFlushRef.current));
        buf.timer = window.setTimeout(() => {
          streamBufRef.current.timer = null;
          flushStream();
        }, wait);
      }
    },
    [flushStream],
  );

  // Load the per-project chat selection (localStorage), the saved providers
  // and the models.dev catalog. The model shows as a plain selection whenever
  // it exists in the selected provider's catalog — never as "custom" — and as
  // a free-text id when it does not (i.e. it was custom before).
  useEffect(() => {
    let active = true;
    providerResolvedRef.current = false;
    const selKey = `v1.chatModel.${projectId}`;
    let persisted: { providerId: string; model: string; thinking?: string } | null = null;
    try {
      persisted = JSON.parse(localStorage.getItem(selKey) ?? 'null');
    } catch {
      persisted = null;
    }
    api
      .getSettings()
      .then((s) => {
        if (!active) return;
        // A disabled provider stays saved for the Settings list but must never be
        // offered here — the server refuses its turns.
        const saved = (s.llm.providers ?? []).filter((p) => !p.disabled);
        setProviders(saved);
        setSettingsModels(s.llm.models ?? []);
        setPermissionMode(s.permissionMode ?? 'ask');
        setRewindApproval(s.rewindApproval ?? false);
        const sel =
          persisted ??
          (initialProviderId || initialModel || initialThinking
            ? {
                providerId: initialProviderId ?? saved[0]?.id ?? '',
                model: initialModel ?? s.llm.defaultModel ?? s.llm.model,
                thinking: initialThinking ?? '',
              }
            : {
                providerId: saved[0]?.id ?? '',
                model: s.llm.defaultModel ?? s.llm.model,
              });
        // A persisted provider that was deleted falls back to the first one.
        let resolvedPID: string;
        if (sel.providerId === '' || saved.some((p) => p.id === sel.providerId)) {
          resolvedPID = sel.providerId;
        } else {
          resolvedPID = saved[0]?.id ?? '';
        }
        setProviderId(resolvedPID);
        setModel(sel.model);
        setThinking(typeof sel.thinking === 'string' ? sel.thinking : '');
        setDefaultThinking(s.defaultThinking ?? '');
        // A selection that came from the New project dialog (persisted is
        // null but initial values are present) is an explicit user pick, not
        // a settings default — persist it like one. The dialog's choice used
        // to live only in navigation state, so the first reload after the
        // opening message lost the model AND the thinking level, and the
        // picker fell back to the account defaults with thinking reading
        // Off. Persisting defaults is still deliberately not done here.
        if (!persisted && (initialProviderId || initialModel || initialThinking)) {
          try {
            lsSet(
              selKey,
              JSON.stringify({
                providerId: resolvedPID,
                model: sel.model,
                thinking: typeof sel.thinking === 'string' ? sel.thinking : '',
              }),
            );
          } catch {
            // storage unavailable — the pick still works for this mount
          }
        }
        // Deliberately not persisted here. Writing the resolved selection on
        // every open froze whatever the settings default was the first time a
        // project was opened, so a later change to the default never showed up
        // in the picker. Only an explicit pick (persistSelection) is remembered.
      })
      .catch(() => {
        // header falls back to the custom model input
      });
    api
      .getProviders()
      .then((r) => {
        if (active) setCatalog(r.providers);
      })
      .catch(() => {
        // catalog unavailable — model input falls back to free text
      });
    return () => {
      active = false;
    };
  }, [projectId]);

  const selectedProvider = useMemo(
    () => providers.find((p) => p.id === providerId) ?? null,
    [providers, providerId],
  );

  // Model list for the selected provider, unioned across catalog entries that
  // share the same base URL.
  const catalogModels = useMemo(() => {
    if (!selectedProvider) return [] as ProviderModel[];
    const byId = new Map<string, ProviderModel>();
    const base = normalizeBaseURL(selectedProvider.baseURL);
    for (const p of catalog) {
      if (normalizeBaseURL(p.baseURL) !== base) continue;
      for (const m of p.models) {
        if (!byId.has(m.id)) byId.set(m.id, m);
      }
    }
    return [...byId.values()];
  }, [catalog, selectedProvider]);

  // A persisted provider can stop serving the selected model (the provider was
  // removed, or the model moved). Point the picker at the provider that owns
  // it so the label and thinking levels resolve, instead of showing a raw id
  // and "thinking off" until the model is re-picked. One-shot per load: after
  // this, a provider switch the user makes is left alone.
  useEffect(() => {
    if (providerResolvedRef.current) return;
    if (!model || providers.length === 0 || catalog.length === 0) return;
    providerResolvedRef.current = true;
    const current = providers.find((p) => p.id === providerId) ?? null;
    if (!current) {
      // The persisted provider was deleted; fall back to whoever serves the
      // model (or Custom when nobody does — a switcher pokes the fresh list).
      const owner = findProviderForModel(providers, catalog, model);
      if (owner && owner.id !== providerId) setProviderId(owner.id);
      return;
    }
    if (providerId === '') return; // Custom is a real pick, never resolved.
    const base = normalizeBaseURL(current.baseURL);
    const serving = catalog.filter(
      (c) => normalizeBaseURL(c.baseURL) === base && c.models.length > 0,
    );
    // Trust the saved provider unless its listing affirmatively excludes the
    // model: an unknown baseURL means a list the catalog has never published,
    // and a published list that merely omits our model is weaker evidence than
    // the user's own pick. Both previously swapped the picker to the first
    // look-alike provider and re-keyed the thinking meta, dropping the level.
    if (
      serving.length > 0 &&
      !serving.some((c) => c.models.some((m) => modelMatches(m.id, model)))
    ) {
      const owner = findProviderForModel(providers, catalog, model);
      if (owner && owner.id !== providerId) setProviderId(owner.id);
    }
  }, [catalog, providers, model, providerId]);

  // A provider-backed model shows as a searchable combobox (free text is also
  // allowed there); only the "Custom" provider gets the plain input. Keeping
  // the element stable while typing prevents focus loss.
  const showFreeText = providerId === '';

  const selectedModelMeta = useMemo(
    () => catalogModels.find((m) => m.id === model) ?? null,
    [catalogModels, model],
  );

  // Text files inline as plain text, so any model accepts them; only images
  // need a vision-capable model. For custom or uncatalogued ids the
  // capability is unknown, so allow images and let the provider decide.
  const supportsImages =
    showFreeText || selectedModelMeta === null || selectedModelMeta.imageInput === true;

  const configuredModel = settingsModels.find((m) => modelMatches(m.id, model));
  const modelLabel =
    findCatalogModel(catalog, model)?.name ||
    selectedModelMeta?.name ||
    configuredModel?.name ||
    (model ? humanizeModelId(model) : '') ||
    'Select model';

  const persistSelection = useCallback(
    (pid: string, m: string, th: string) => {
      try {
        lsSet(
          `v1.chatModel.${projectId}`,
          JSON.stringify({ providerId: pid, model: m, thinking: th }),
        );
      } catch {
        // storage unavailable — ignore
      }
    },
    [projectId, sessionId],
  );

  const changeProvider = (pid: string) => {
    setProviderId(pid);
    // Do NOT reset the model here: the picker keeps the custom draft alive
    // and commits a model only when the user selects one (or saves the draft),
    // so switching provider options never erases a typed custom model.
  };

  const changeModel = (m: string) => {
    setModel(m);
    applyThinkingForModel(m);
  };

  // Applies the new model's thinking level immediately when its options are
  // cached; otherwise resets to the loading state and the fetch resolves it
  // from the global default. A user picking a model is a fresh selection, so
  // the previous setting is not kept.
  const applyThinkingForModel = (m: string) => {
    const cached = m ? thinkingMetaCache.current.get(`${providerId}|${m}`) : undefined;
    if (cached) {
      setThinkingMeta(cached);
      const lvl = freshThinkingLevel(defaultThinking, cached);
      setThinking(lvl);
      persistSelection(providerId, m, lvl);
    } else {
      setThinkingMeta(null);
      setThinking('');
      persistSelection(providerId, m, '');
    }
  };

  // Thinking options come from the provider's own /models endpoint (server
  // resolves it, with a family fallback when the endpoint publishes nothing).
  // Results are cached per provider+model so switching back is instant.
  const [thinkingMeta, setThinkingMeta] = useState<{ levels: string[]; off: boolean } | null>(
    null,
  );
  const [thinkingLoading, setThinkingLoading] = useState(false);
  const thinkingMetaCache = useRef(new Map<string, { levels: string[]; off: boolean }>());

  useEffect(() => {
    if (!model.trim()) {
      setThinkingMeta(null);
      return;
    }
    const key = `${providerId}|${model}`;
    // The in-memory map is per mount; fall back to the persisted cache so
    // reopening a project doesn't refetch the provider's /models for a model
    // we already asked about.
    const cached = thinkingMetaCache.current.get(key) ?? readThinkingMeta(key);
    if (cached) {
      thinkingMetaCache.current.set(key, cached);
      setThinkingMeta(cached);
      setThinkingLoading(false);
      return;
    }
    let active = true;
    setThinkingLoading(true);
    api
      .providerThinking(providerId, model)
      .then((r) => {
        if (!active) return;
        const meta = { levels: r.levels ?? [], off: r.off ?? false };
        thinkingMetaCache.current.set(key, meta);
        writeThinkingMeta(key, meta);
        setThinkingMeta(meta);
        // A fresh selection uses the global default thinking level when the
        // model supports it, otherwise its lowest level.
        setThinking((prev) => (prev === '' ? freshThinkingLevel(defaultThinking, meta) : prev));
      })
      .catch(() => {
        // Keep the last good meta for this model when the refresh fails
        // (flaky endpoint): an empty option list would blank the persisted
        // level and display Off, which read like the setting had reset.
      })
      .finally(() => {
        if (active) setThinkingLoading(false);
      });
    return () => {
      active = false;
    };
  }, [providerId, model, defaultThinking]);
  // The selectable levels: published levels (with 'none' folded into Off),
  // otherwise a single On.
  const thinkingOptions = useMemo(() => {
    if (!thinkingMeta) return [] as string[];
    const levels = thinkingMeta.levels.filter((l) => l !== 'none');
    if (levels.length > 0) return levels;
    return ['on'];
  }, [thinkingMeta]);
  // Off sends nothing, unless the model spells it 'none' (OpenAI) — then it's
  // sent explicitly, because those models require reasoning_effort to be set.
  const thinkingOffValue = thinkingMeta?.levels.includes('none') ? 'none' : '';
  const thinkingOffSupported = (thinkingMeta?.off ?? false) || thinkingOffValue !== '';
  // The level actually sent: 'off' sends nothing (or 'none'), otherwise the
  // selection. A persisted level is trusted even when the fetched option list
  // mismatches — the models.dev fallback can publish different names than the
  // provider actually accepts, and degrading the picker to off after a
  // leave+return looked like the setting had reset itself.
  const thinkingEffort =
    thinking === 'off' ? thinkingOffValue : thinking ? thinking : '';
  // What the button/popup show: the current selection, with Off standing in
  // for "unset" when the model supports turning thinking off.
  const thinkingDisplay =
    thinking === 'off' || (!thinkingEffort && thinkingMeta?.off)
      ? 'off'
      : thinkingEffort || '';
  // Button colors escalate with the level (low = green … max = red).
  const thinkingColor =
    thinkingDisplay === 'off' || thinkingDisplay === ''
      ? { text: 'text-dim', border: 'border-border' }
      : (THINKING_LEVEL_COLORS[thinkingDisplay] ?? { text: 'text-accent', border: 'border-accent/60' });
  const thinkingLabel =
    thinkingDisplay === 'off' ? 'Off' : thinkingDisplay === 'on' ? 'On' : thinkingDisplay;
  // Show the button while a new model's options are still loading, with a
  // placeholder instead of a wrong value.
  const showThinking = thinkingLoading || thinkingOptions.length > 0;

  const modelOverride = model.trim() || undefined;
  const providerOverride = providerId || undefined;
  const hasModel = modelOverride !== undefined;

  // Fetches the project's persisted pending ask_user question, if any, and
  // remembers its request id so the transcript block can answer it. The
  // server clears the record when the question is answered, times out, or a
  // new turn starts.
  const refreshPendingAsk = useCallback(async () => {
    try {
      const p = await api.askPending(projectId, sessionId);
      if (p.pending && p.requestId && p.question) {
        const questions: AskQuestionView[] =
          p.questions && p.questions.length > 0
            ? p.questions.map((q) => ({
                question: q.question,
                options: askOptionViews(q.options),
                multi: q.multi === true,
              }))
            : [{ question: p.question, options: askOptionViews(p.options) }];
        setAskPrompt({ requestId: p.requestId, questions });
      } else {
        setAskPrompt(null);
      }
    } catch {
      // network hiccup — a live stream still surfaces the ask via SSE
    }
  }, [projectId, sessionId]);

  // Fetches the run's queued messages (they live server-side, so they survive
  // reloads and reconnects).
  const refreshQueue = useCallback(async () => {
    if (!sessionId) return;
    try {
      const q = await api.chatQueue(projectId, sessionId);
      queuedRef.current = q.messages ?? [];
      if ((q.messages ?? []).length === 0) resumeTriesRef.current = 0;
      setQueued(q.messages ?? []);
      setSteering(q.steering ?? []);
    } catch {
      // transient — the block catches up on the next refresh
    }
  }, [projectId, sessionId]);

  // Maps stored rows to transcript items. Shared by the newest-page load and the
  // older-page reader: both need exactly this mapping, and a chunk boundary must
  // not change how a row looks.
  const mapMessages = useCallback(
    (msgs: ChatMessage[], startUserAt: number): Item[] => {
      const mapped: Item[] = [];
      let lastUserAt = startUserAt;
      for (const m of msgs) {
        if (m.role === 'tool') {
          const name = m.tool ? parseToolName(m.tool) : 'tool';
          // Pure success acks ({"ok":true,...} with no payload) are noise —
          // the call chip already tells the story. Failures and
          // output-bearing results (read_file, run_command, …) stay.
          if (isNoiseResult(m.content)) continue;
          const ownerIdx = findAssistantIndexForToolResult(mapped, parseToolCallId(m.tool));
          const owner = ownerIdx >= 0 ? mapped[ownerIdx] : undefined;
          if (owner && owner.kind === 'msg' && owner.role === 'assistant') {
            owner.toolResults = [
              ...(owner.toolResults ?? []),
              { name, detail: m.content, display: parseToolDisplay(m.tool) },
            ];
          } else {
            mapped.push({
              kind: 'msg',
              key: m.id,
              role: 'assistant',
              content: '',
              toolResults: [{ name, detail: m.content, display: parseToolDisplay(m.tool) }],
            });
          }
        } else if (m.role === 'assistant') {
          const item: MsgItem = {
            kind: 'msg',
            key: m.id,
            role: 'assistant',
            content: m.content,
            reasoning: m.reasoning,
            sentAt: Number(m.createdAt) * 1000,
            usage: m.usage ? { ...m.usage, model: m.model || m.usage.model } : undefined,
          };
          // Turn-final messages carry the duration of the turn they closed:
          // the final reply's timestamp minus the triggering user message's.
          if (item.usage && lastUserAt > 0) {
            item.elapsedMs = (Number(m.createdAt) - lastUserAt) * 1000;
          }
          const calls = m.tool ? parseToolCalls(m.tool) : null;
          if (calls) {
            // set_todos repeats are pure progress noise — only the first call
            // of a message is worth a chip. list_files with no path is noise
            // too (it just lists the workspace root).
            let seenTodos = false;
            item.toolCalls = calls.filter((c) => {
              if (c.name === 'set_todos') {
                if (seenTodos) return false;
                seenTodos = true;
              }
              if (c.name === 'list_files' && !meaningfulDetail(c.detail)) return false;
              return true;
            });
          }
          mapped.push(item);
        } else if (m.role === 'user') {
          lastUserAt = Number(m.createdAt);
          // The marker is persisted with the row, so a steered message and an
          // agent-injected one keep their own styling across a reload — they
          // used to fall back to looking like something the user typed.
          const marker = markerName(typeof m.tool === 'string' ? m.tool : '');
          const background = marker === 'background';
          const injected = !writtenByUser(marker) && !background;
          const atts = m.attachments?.map((a, i) => ({
            ...a,
            // Every attachment gets its endpoint URL, not just images: the
            // non-image chip opens a viewer that fetches this.
            url: messageAttachmentUrl(projectId, m.id, i),
          }));
          if (injected) {
            // Screenshots belong inside the screenshot_app tool card (which
            // folds into CollapsedToolsGroup) rather than a separate standalone
            // "From the agent" bubble.
            if (!foldScreenshotIntoItems(mapped, atts) && atts && atts.length > 0) {
              mapped.push({
                kind: 'msg',
                key: m.id,
                role: 'assistant',
                content: '',
                sentAt: Number(m.createdAt) * 1000,
                toolCalls: [{ name: 'screenshot_app', detail: '{}', attachments: atts }],
              });
            }
            continue;
          }
          // Who wrote the row is a fact the server recorded with it, not
          // something to guess from position: a user row that follows tool
          // calls is often the reader's own message sent mid-turn, which the
          // queue runs as a follow-up turn.
          mapped.push({
            kind: 'msg',
            key: m.id,
            role: 'user',
            content: m.content,
            background,
            steered: marker === 'steer',
            injected: false,
            sentAt: Number(m.createdAt) * 1000,
            attachments: atts,
          });
          if (!background) lastUserAt = Number(m.createdAt);
        } else if (m.role === 'notice') {
          // Something the transcript did to itself (a compaction). It belongs
          // in the flow of the chat, where it happened, and it is never sent to
          // the model — the server skips these rows when it rebuilds history.
          mapped.push({
            kind: 'msg',
            key: m.id,
            role: 'assistant',
            content: m.content,
            notice: true,
            sentAt: Number(m.createdAt) * 1000,
          });
        } else {
          mapped.push({
            kind: 'msg',
            key: m.id,
            role: 'error',
            content: m.content,
            sentAt: Number(m.createdAt) * 1000,
          });
        }
      }
      return mapped;
    },
    [projectId],
  );

  // Oldest persisted message id in a transcript (0 when there is none).
  const oldestKey = (list: Item[]): number => {
    for (const it of list) {
      if (it.kind !== 'msg') continue;
      const id = Number(it.key);
      if (id > 0) return id;
    }
    return 0;
  };

  // Prepend an older page, holding the reader's place: the rows above the
  // viewport grow, so the scroll offset is corrected by the height they added.
  // Pinned to the bottom there is nothing to correct — the pin follows.
  const pendingAdjustRef = useRef<{ prevH: number; prevTop: number; toBottom: boolean } | null>(null);
  // Set when a whole transcript is swapped in (cache seed, session switch, a
  // reload that replaced every row). The pin is applied in the layout effect
  // below, i.e. before paint: pinning in a passive effect paints the top of the
  // thread for a frame and then jumps to the bottom.
  const pinPendingRef = useRef(false);
  // Stitch a page boundary where `older` ended on an assistant tool-call row
  // and `newer` began with the `role: "tool"` result row(s) for that call (which
  // `mapMessages` turned into a synthetic assistant wrapper with `toolResults`
  // and no `toolCalls`).
  const stitchPageBoundary = useCallback((older: Item[], newer: Item[]): Item[] => {
    if (older.length === 0 || newer.length === 0) return [...older, ...newer];
    const first = newer[0];
    if (
      first &&
      first.kind === 'msg' &&
      first.role === 'assistant' &&
      !first.content &&
      !first.reasoning &&
      (!first.toolCalls || first.toolCalls.length === 0) &&
      first.toolResults &&
      first.toolResults.length > 0
    ) {
      const targetIdx = findAssistantIndexForToolResult(older);
      if (targetIdx >= 0) {
        const target = older[targetIdx];
        if (target && target.kind === 'msg' && target.role === 'assistant') {
          const nextOlder = older.slice();
          nextOlder[targetIdx] = {
            ...target,
            toolResults: [...(target.toolResults ?? []), ...first.toolResults],
          };
          return canonicalizeTranscriptItems([...nextOlder, ...newer.slice(1)]);
        }
      }
    }
    if (
      first &&
      first.kind === 'msg' &&
      first.role === 'assistant' &&
      !first.content &&
      !first.reasoning &&
      (!first.toolResults || first.toolResults.length === 0) &&
      first.toolCalls &&
      first.toolCalls.length === 1 &&
      first.toolCalls[0].name === 'screenshot_app' &&
      first.toolCalls[0].attachments &&
      first.toolCalls[0].attachments.length > 0
    ) {
      const nextOlder = older.slice();
      if (foldScreenshotIntoItems(nextOlder, first.toolCalls[0].attachments)) {
        return canonicalizeTranscriptItems([...nextOlder, ...newer.slice(1)]);
      }
    }
    return canonicalizeTranscriptItems([...older, ...newer]);
  }, []);

  const prependOlder = useCallback((older: Item[]) => {
    if (older.length === 0) return;
    // A page can arrive twice (a scroll-triggered load racing the background
    // backfill): rows already on screen are skipped rather than duplicated.
    const have = new Set(itemsRef.current.map((it) => it.key));
    const fresh = older.filter((it) => !have.has(it.key));
    if (fresh.length === 0) return;
    const box = scrollRef.current;
    // Pinned to the bottom, the view has to end up at the bottom again; reading
    // further up, it has to keep the same rows under the viewport.
    const toBottom = !box || box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    if (box) {
      pendingAdjustRef.current = { prevH: box.scrollHeight, prevTop: box.scrollTop, toBottom };
    }
    const combined = stitchPageBoundary(fresh, itemsRef.current);
    itemsRef.current = combined;
    setItems((prev) => stitchPageBoundary(fresh, prev));
  }, [stitchPageBoundary]);

  // Apply that correction before the browser paints. A requestAnimationFrame
  // runs after paint, so the content had already shifted for one frame every
  // time a page landed — which is what made a backfill look like the app
  // glitching.
  useLayoutEffect(() => {
    const adj = pendingAdjustRef.current;
    if (!adj) {
      if (!pinPendingRef.current) return;
      pinPendingRef.current = false;
      // Only a reader who was following the bottom gets moved; someone reading
      // history stays exactly where they are — and a reader whose swipe-up
      // happened mid-stream keeps their place too (holdTop is only released
      // once they scroll back into pin range).
      if (!nearBottomRef.current || holdTopRef.current) return;
      const box = scrollRef.current;
      if (!box) return;
      box.scrollTop = box.scrollHeight;
      pinnedTopRef.current = box.scrollTop;
      return;
    }
    pendingAdjustRef.current = null;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = adj.toBottom ? el.scrollHeight : adj.prevTop + (el.scrollHeight - adj.prevH);
  }, [items]);

  // Keep the history already on screen when a reload only brings the newest
  // page: every row older than that page's first message is still valid, so it
  // is carried over instead of being refetched page by page.
  const mergeTail = useCallback((prev: Item[], fresh: Item[]): Item[] => {
    const firstFresh = fresh.find((it) => it.kind === 'msg' && Number(it.key) > 0);
    if (!firstFresh) return fresh;
    const cut = Number(firstFresh.key);
    const older = prev.filter((it) => it.kind === 'msg' && Number(it.key) > 0 && Number(it.key) < cut);
    if (older.length === 0) return fresh;
    return stitchPageBoundary(older, fresh);
  }, [stitchPageBoundary]);

  // Rows this client created while a fetch was in flight are newer than the
  // page that just arrived, so replacing the transcript wholesale would swallow
  // them — that is how a message sent right after an error vanished from the
  // chat until the session was reopened. A live row is kept when it was created
  // after the fetch started (live keys are `u`/`s`/`t`/`e` plus a counter) and
  // the page does not already carry it: the persisted copy has a numeric id, so
  // the two are matched by role and text instead.
  const withLiveTail = useCallback((fresh: Item[], mark: number): Item[] => {
    const newestFresh = newestId(fresh);
    // Check the active run/stream refs (not only whether a message row in
    // `itemsRef` still had `streaming === true`): once a turn has finished
    // (`!turnActive`), stale synthetic `tN` / `sN` rows from earlier rounds
    // must not survive `load()` at the tail of `fresh` after the turn's final
    // summary.
    const turnActive =
      Boolean(streamingRef.current) ||
      Boolean(runActiveRef.current) ||
      Boolean(watchRef.current) ||
      Boolean(mainStreamRef.current);
    let lastPersisted = 0;
    const currentWithAnchors = itemsRef.current.map((it) => {
      const n = Number(it.key);
      if (Number.isFinite(n) && n > 0) {
        if (n > lastPersisted) lastPersisted = n;
        return it;
      }
      const afterId =
        typeof it.afterId === 'number' && Number.isFinite(it.afterId) && it.afterId >= 0
          ? it.afterId
          : lastPersisted;
      return it.afterId === afterId ? it : { ...it, afterId };
    });
    const live: Item[] = [];
    for (const it of currentWithAnchors) {
      const m = /^[uste](\d+)$/.exec(it.key);
      if (!m) continue;
      const seq = Number(m[1]);
      const afterId = it.afterId ?? 0;
      const freshAfter = fresh.filter((f) => {
        const id = Number(f.key);
        return Number.isFinite(id) && id > afterId;
      });
      // A user or assistant row is something the reader has already seen. A
      // reload whose snapshot predates the send — or the turn that produced
      // the reply — must not erase it, or a message disappears mid-generation
      // with nothing left to retry from. Error and tool rows are transient UI
      // state, so they only survive when they postdate the fetch.
      const message = it.kind === 'msg' && (it.role === 'user' || it.role === 'assistant');
      if (!message && seq <= mark) continue;
      if (it.kind === 'tool') {
        if (!turnActive) continue;
        const toolSigs = new Set<string>();
        for (const f of freshAfter) {
          if (f.kind !== 'msg') continue;
          for (const c of f.toolCalls ?? []) toolSigs.add(`call\u0000${c.name}\u0000${c.detail}`);
          for (const r of f.toolResults ?? []) toolSigs.add(`res\u0000${r.name}\u0000${r.detail}`);
        }
        const callSig = it.call !== undefined ? toolSigs.has(`call\u0000${it.name}\u0000${it.call}`) : false;
        const resSig = it.detail ? toolSigs.has(`res\u0000${it.name}\u0000${it.detail}`) : false;
        if (resSig || (callSig && !it.running)) continue;
        if (!it.running && afterId < newestFresh) continue;
        live.push(it);
        continue;
      }
      if (it.kind !== 'msg') {
        if (!turnActive) continue;
        live.push(it);
        continue;
      }
      if (
        freshAfter.some(
          (f) => f.kind === 'msg' && f.role === it.role && f.content === it.content,
        )
      ) {
        continue;
      }
      if (it.role === 'user' && seq <= mark && afterId < newestFresh && !turnActive) {
        continue;
      }
      const liveText = it.content.trim();
      if (it.role === 'assistant') {
        if (!turnActive && (seq <= mark || afterId <= newestFresh)) {
          continue;
        }
        const covered =
          liveText !== '' &&
          freshAfter.some(
            (f) =>
              f.kind === 'msg' &&
              f.role === 'assistant' &&
              Boolean(f.content.trim()) &&
              (f.content.trim().startsWith(liveText) ||
                (liveText.length >= 64 && f.content.trim().includes(liveText))),
          );
        if (covered) {
          // The persisted transcript already carries this assistant round after
          // `afterId` — drop the synthetic copy so it cannot duplicate or sink
          // below newer persisted rows.
          continue;
        }
        // A settled round (`!it.streaming`) whose anchor predates newer
        // persisted rows in `fresh` has already been committed to SQLite (for
        // example a short flushed prefix or a reasoning-only round closed by
        // tool_start). Keeping it would pin an orphan copy below newer rows.
        if (!it.streaming && (!liveText || afterId < newestFresh)) {
          continue;
        }
      }
      live.push(it);
    }
    return canonicalizeTranscriptItems(live.length === 0 ? fresh : [...fresh, ...live]);
  }, []);

  // Pull every older page in the background, so the device ends up holding the
  // whole thread. A finished chat is then never fetched again, and the minimap
  // (which maps the messages it has) covers all of it rather than the last page.
  // The pages are collected and applied in one prepend at the end: inserting a
  // page every few hundred milliseconds made the whole transcript redraw again
  // and again, which read as the app glitching.
  const backfillingRef = useRef(false);
  const backfill = useCallback(
    async () => {
      if (backfillingRef.current) return;
      backfillingRef.current = true;
      try {
        let before = oldestKey(itemsRef.current);
        let collectedRaw: ChatMessage[] = [];
        let more = false;
        while (before > 0) {
          const page = await api.getMessagesPage(projectId, sessionId, CHAT_PAGE, before);
          // A session switch destroys the whole premise; drop everything. A
          // newer load for the SAME session merely raced this backfill — the
          // collected prefix is still valid (prependOlder skips rows already
          // on screen), and discarding it here is what kept the cache
          // incomplete while turns fired reloads, so scroll-up kept fetching.
          if (sessionIdRef.current !== sessionId) return;
          if (page.messages.length === 0) {
            more = page.hasMore;
            break;
          }
          collectedRaw = [...page.messages, ...collectedRaw];
          more = page.hasMore;
          const next = Number(page.messages[0]?.id ?? 0);
          if (!more || !next || next >= before) break; // no progress — stop
          before = next;
        }
        const collected = collectedRaw.length > 0 ? mapMessages(collectedRaw, 0) : [];
        if (collected.length > 0) {
          prependOlder(collected);
          setHasOlder(more);
          writeChatCache(projectId, sessionId, itemsRef.current, !more);
        } else if (!more) {
          setHasOlder(false);
        }
      } catch {
        // Offline or interrupted: the next open picks it up again.
      } finally {
        backfillingRef.current = false;
      }
    },
    [mapMessages, prependOlder, projectId, sessionId],
  );

  const load = useCallback(async (opts?: { quiet?: boolean }) => {
    if (!sessionId) return;
    // A session switch while this fetch is in flight must not let the old
    // session's messages overwrite the new one's transcript.
    const loadSession = sessionId;
    const loadSeq = ++loadSeqRef.current;
    // Live rows created after this point must survive the swap below, and a
    // failure the user dismissed while this fetch was running must not return.
    const liveMark = counterRef.current;
    const errorsMark = errorsClearedRef.current;
    // Show the last transcript we saw for this session straight away — a blank
    // chat on a slow link is worse than a slightly stale one — then let the
    // fetch below replace it. A quiet reload (turn end, run finished while we
    // were away) keeps whatever is on screen and swaps it when the fetch lands,
    // so the transcript never flashes back to a skeleton.
    const cached = readChatCache(projectId, sessionId);
    // True when the rows painted before this load are exactly this cache: the
    // pre-paint seed in the layout effect already put them on screen.
    const seeded =
      cached != null &&
      seededRef.current?.session === loadSession &&
      seededRef.current.newest === cached.newest &&
      itemsRef.current.length === cached.items.length;
    if (!opts?.quiet) {
      if (cached) {
        if (!seeded) {
          itemsRef.current = cached.items;
          setItems(cached.items);
          pinPendingRef.current = true;
        }
        setHasOlder(!cached.complete);
        setLoading(false);
      } else {
        setLoading(itemsRef.current.length === 0);
      }
    }
    setLoadError(null);
    // Start the page fetch now instead of after the status round trip: two
    // serial requests are two chances to see a blank pane, and the page is
    // needed on every path that is not a finished chat served from its cache.
    let pageErr: unknown = null;
    const pagePromise =
      !cached || !cached.complete
        ? api.getMessagesPage(projectId, sessionId, CHAT_PAGE).catch((e: unknown) => {
            pageErr = e;
            return null;
          })
        : null;
    try {
      // A finished chat never changes, and the cache records the id it ends on.
      // When the server reports the same id and nothing is running, the stored
      // transcript is authoritative — no message fetch at all.
      const status = await api.chatStatus(projectId, sessionId).catch(() => null);
      if (loadSeqRef.current !== loadSeq || sessionIdRef.current !== loadSession) return;
      const cacheFresh =
        cached != null &&
        cached.complete &&
        cached.newest > 0 &&
        status != null &&
        !status.running &&
        cached.newest === (status.lastMessageId ?? 0);
      if (cacheFresh && cached) {
        if (!seeded) {
          const kept = withLiveTail(cached.items, liveMark);
          itemsRef.current = kept;
          setItems(kept);
          pinPendingRef.current = true;
        }
        setHasOlder(false);
        transcriptMarkRef.current = { session: loadSession, id: cached.newest };
        setLoading(false);
        return;
      }

      // Only the newest page: the turns the reader came back for are at the
      // bottom, and serialising a long history before showing anything is what
      // made a big chat slow to open.
      const page = pagePromise ? await pagePromise : await api.getMessagesPage(projectId, sessionId, CHAT_PAGE);
      if (!page) throw pageErr ?? new Error('The transcript could not be loaded.');
      // When a single turn persists more than CHAT_PAGE (20) SQLite rows (tool
      // calls + results + screenshots), bridge any gap back to the last
      // contiguous loaded id (`transcriptMarkRef`) before `mapMessages` runs so
      // tool results pair with their call rows across page boundaries and the
      // middle of the turn is not left out of `mergeTail`.
      let rawMessages = page.messages;
      let pageHasMore = page.hasMore;
      const loadedMark =
        transcriptMarkRef.current.session === loadSession && transcriptMarkRef.current.id > 0
          ? transcriptMarkRef.current.id
          : 0;
      if (loadedMark > 0 && rawMessages.length > 0 && pageHasMore) {
        let oldestRaw = Number(rawMessages[0]?.id ?? 0);
        let gapPages = 0;
        while (pageHasMore && oldestRaw > loadedMark + 1 && gapPages < 25) {
          const olderPage = await api.getMessagesPage(projectId, sessionId, CHAT_PAGE, oldestRaw);
          if (loadSeqRef.current !== loadSeq || sessionIdRef.current !== loadSession) return;
          if (olderPage.messages.length === 0) {
            pageHasMore = olderPage.hasMore;
            break;
          }
          rawMessages = [...olderPage.messages, ...rawMessages];
          pageHasMore = olderPage.hasMore;
          const nextOldest = Number(olderPage.messages[0]?.id ?? 0);
          if (!nextOldest || nextOldest >= oldestRaw) break;
          oldestRaw = nextOldest;
          gapPages++;
        }
      }
      const fetched = mapMessages(rawMessages, 0);
      const mapped =
        errorsClearedRef.current === errorsMark
          ? fetched
          : fetched.filter((it) => !(it.kind === 'msg' && it.role === 'error'));
      // Drop the result if a newer load started or the session changed while
      // the fetch was in flight (switching mid-load shows the old transcript).
      if (loadSeqRef.current !== loadSeq || sessionIdRef.current !== loadSession) return;
      const merged = withLiveTail(pageHasMore ? mergeTail(itemsRef.current, mapped) : mapped, liveMark);
      const keptHistory = merged.length > mapped.length;
      const bridgedGap =
        loadedMark > 0 &&
        rawMessages.length > 0 &&
        Number(rawMessages[0]?.id ?? 0) <= loadedMark + 1;
      // Only touch state when the fetch actually changed the thread. A poll or a
      // turn-end reload of an unchanged chat then commits nothing, so the rows
      // are not even re-rendered — the previous objects stay on screen.
      const changed =
        opts?.quiet !== true || transcriptSignature(merged) !== transcriptSignature(itemsRef.current);
      itemsRef.current = merged;
      if (changed) {
        setItems(merged);
        pinPendingRef.current = true;
      }
      const stillHasOlder = pageHasMore && (!keptHistory || !bridgedGap || hasOlderRef.current);
      setHasOlder(stillHasOlder);
      transcriptMarkRef.current = { session: loadSession, id: newestId(mapped) };
      writeChatCache(projectId, sessionId, merged, !stillHasOlder);
      // Fill the rest of the thread in behind the reader, unless it is already
      // here (a reload that only brought new turns must not refetch it).
      if (stillHasOlder) void backfill();

      // Runs that finished while the app was away are discovered here (the
      // live SSE event was lost). Notify for the newest one, unless it was
      // already notified live or on a previous load.
      const finished = findLastFinishedAssistant(mapped);
      if (finished) {
        if (runActiveRef.current || streamingRef.current || watchRef.current || mainStreamRef.current) {
          // A refetch inside a running turn: the run continues (a follow-up turn
          // from the queue, or this very turn's committed rounds), so it is not
          // finished. Leaving the marker alone lets the turn that really ends the
          // run notify, live or on the next load.
        } else if (lastNotifiedRef.current === null) {
          // First time opening this session — seed the marker without
          // notifying for pre-existing history.
          lastNotifiedRef.current = finished.key;
          try { localStorage.setItem(notifiedKey, finished.key); } catch {}
        } else if (finished.key !== lastNotifiedRef.current) {
          // The server pushes a notification the moment a turn finishes, so by
          // the time the user comes back it has already been delivered. The
          // in-page copy is the fallback for a device with no push
          // subscription — without the check it waits for the user to return
          // (this code only runs when the page loads) and lands minutes after
          // the turn ended, which is the delay people reported.
          if (!(await pushActive())) {
            if (finished.error) {
              void notifyTurnError(projectId, sessionId, projectName, sessionNameRef.current);
            } else {
              void notifyTurnDone(projectId, sessionId, projectName, sessionNameRef.current);
            }
          }
          lastNotifiedRef.current = finished.key;
          try { localStorage.setItem(notifiedKey, finished.key); } catch {}
        }
      }
    } catch (e) {
      setLoadError(errMsg(e));
    } finally {
      if (!opts?.quiet) setLoading(false);
      // Re-surface a question the agent asked while the app was away — the
      // card must survive reloads and reconnects, not just live streams.
      void refreshPendingAsk();
    }
  }, [projectId, sessionId, projectName, notifiedKey, refreshPendingAsk, mapMessages, mergeTail, withLiveTail, backfill]);

  // Fetch the next-older page on demand (scrolling up), holding the reader's
  // place.
  const loadOlder = useCallback(async () => {
    // A running backfill is already pulling this page in, and two writers
    // prepending at once is what made the transcript redraw twice.
    if (!hasOlder || loadingOlderRef.current || backfillingRef.current) return;
    const before = oldestKey(itemsRef.current);
    if (!before) return;
    loadingOlderRef.current = true;
    try {
      const page = await api.getMessagesPage(projectId, sessionId, CHAT_PAGE, before);
      setHasOlder(page.hasMore);
      prependOlder(mapMessages(page.messages, 0));
      writeChatCache(projectId, sessionId, itemsRef.current, !page.hasMore);
    } catch {
      // Transient: the next scroll up tries again.
    } finally {
      loadingOlderRef.current = false;
    }
  }, [hasOlder, mapMessages, prependOlder, projectId, sessionId]);
  // A newest page shorter than the viewport leaves nothing to scroll, so the
  // reader could never reach the older pages. Top the view up until it fills.
  useEffect(() => {
    if (!hasOlder || loading) return;
    const el = scrollRef.current;
    if (!el) return;
    if (el.scrollHeight <= el.clientHeight + 80) void loadOlder();
  }, [items, hasOlder, loading, loadOlder]);

  useEffect(() => {
    void load();
    void refreshQueue();
    // Mermaid is only needed once a reply contains a diagram, but the download
    // is what makes the first one slow: start it on idle so the render itself
    // is the only wait.
    prefetchMermaid();
  }, [load, refreshQueue]);

  // Load the chat sessions, restoring the last-used thread for this project
  // when available, otherwise the project's default.
  useEffect(() => {
    api
      .listSessions(projectId)
      .then((res) => {
        const list = res.sessions ?? [];
        setSessions(list);
        // Switching away aborts the old session's live stream so its events
        // can't land on the new session's transcript.
        abortRef.current?.abort();
        setBgRunning([]);
        setSessionId((prev) => {
          if (prev) return prev;
          // Deep link from a notification → open that exact chat.
          const deep = new URLSearchParams(window.location.search).get('session');
          if (deep && list.some((s) => s.id === deep)) {
            // Keep the stored session in step: settings' back button restores
            // `/project/:id` without the query, and a stale stored id would
            // open a different thread than the one being worked in.
            lsSet(sessionStorageKey(projectId), deep);
            return deep;
          }
          const stored = localStorage.getItem(sessionStorageKey(projectId));
          if (stored && list.some((s) => s.id === stored && !s.archived)) return stored;
          const def = list.find((s) => !s.archived)?.id || '';
          if (def) lsSet(sessionStorageKey(projectId), def);
          return def;
        });
      })
      .catch(() => {});
  }, [projectId]);

  // rememberSession records the session in localStorage and in the URL. The URL
  // half matters: an iOS PWA can restore a stale page URL when it resumes, and a
  // `?session=` there is a deep link that deliberately outranks the stored one
  // (that is what makes a notification tap open the right chat). Leaving the URL
  // pointing at whichever session the page was first opened with therefore made
  // the app reopen that one instead of the one actually being worked in.
  const rememberSession = useCallback(
    (id: string) => {
      lsSet(sessionStorageKey(projectId), id);
      const url = new URL(window.location.href);
      if (url.searchParams.get('session') !== id) {
        url.searchParams.set('session', id);
        window.history.replaceState(window.history.state, '', url);
      }
    },
    [projectId],
  );

  // Starts a fresh chat thread and switches to it.
  const createNewSession = useCallback(async () => {
    setCreatingSession(true);
    try {
      const res = await api.createSession(projectId);
      setSessions((prev) => [...prev, res.session]);
      markSessionUnused(projectId, res.session.id);
      setSessionId(res.session.id);
      rememberSession(res.session.id);
      onSessionsOpenChange(false);
    } catch {
      // leave the modal open; the list is unchanged
    } finally {
      setCreatingSession(false);
    }
  }, [projectId, onSessionsOpenChange, rememberSession]);

  // Keep the queue block in sync while a run is active — messages drain to
  // follow-up turns as they finish. The status poll above refreshes it every
  // 3s regardless of streaming state, so a detached tab never goes stale.
  useEffect(() => {
    if (!streaming) return;
    return () => void refreshQueue();
  }, [streaming, refreshQueue]);

  // Context fill for the ring: on mount, after each finished turn, when the
  // popup opens — and whenever the selected model changes (the ring's budget
  // follows the model's context window). Stale responses are dropped so an
  // older fetch can't overwrite a newer one.
  const loadContext = useCallback(
    (force = false) => {
      const req = ++ctxReqRef.current;
      setCtxLoading(true);
      api
        .contextUsage(projectId, sessionId, model.trim() || undefined, providerId || undefined, force)
        .then((c) => {
          if (ctxReqRef.current === req) setCtx(c);
        })
        .catch(() => {})
        .finally(() => {
          if (ctxReqRef.current === req) setCtxLoading(false);
        });
    },
    [projectId, sessionId, model, providerId],
  );
  useEffect(() => {
    loadContext();
  }, [loadContext]);

  // Plan usage for the rings button. Re-read when the provider changes (another
  // provider is another account) and refreshed on demand when the popup opens.
  const loadUsage = useCallback(
    (force = false) => {
      const req = ++usageReqRef.current;
      setUsageLoading(true);
      api
        .providerUsage(providerId || undefined, force)
        .then((u) => {
          if (usageReqRef.current === req) setUsage(u);
        })
        .catch(() => {
          // A failed read must not leave the button permanently dead: it stays
          // live so opening the popup can say what went wrong.
          if (usageReqRef.current === req) setUsage({ supported: true, error: 'request failed' });
        })
        .finally(() => {
          if (usageReqRef.current === req) setUsageLoading(false);
        });
    },
    [providerId],
  );
  useEffect(() => {
    loadUsage();
  }, [loadUsage]);

  // Auto-scroll on new content, but only while the user is already at (or near)
  // the bottom — otherwise reading history during a stream gets yanked around.
  // Declared here because the run-status effect below re-pins on return.
  const nearBottomRef = useRef(true);
  // When the reader last scrolled up themselves. A growth-triggered pin skips
  // that moment so it can never fight a finger on the screen.
  const lastUpScrollRef = useRef(0);
  // Set once the reader has pulled well above the last pin while a stream is
  // running, and cleared when they come back. The 250ms up-scroll window alone
  // was not enough on touch: pauses between swipes outlast it, so every
  // growth-triggered pinBottom fired again and dragged the reader back down
  // mid-read. While this is set the bottom pin stays off; scrolling back near
  // the bottom, or sending a message, releases it.
  const holdTopRef = useRef(false);
  // The scrollTop our last pin landed on. Sticking is judged against this rather
  // than against the distance to the bottom: a pin's own scroll event can arrive
  // after React has committed another chunk of the stream, so measuring the gap
  // there reads as "the user scrolled away" and disengages the pin partway
  // through a run. A position at or below the last pin is either that pin or the
  // user moving further down; only a position above it means they left.
  const pinnedTopRef = useRef(0);
  // The scrollTop of the previous scroll event, so a scroll can be classified
  // as the user moving up (reveal the jump button) or a pin moving down.
  const prevTopRef = useRef(0);
  // What the reader is looking at while away from the bottom: the first row
  // in the viewport and where it sits within it. Content that grows ABOVE the
  // viewport afterwards — an image decoding in an older row, a diagram
  // finishing layout — shifts everything down without moving scrollTop (the
  // container sets overflow-anchor:none by design), so the view silently
  // slides up over older messages. The resize observer re-anchors to this
  // whenever the content box changes while the reader is not at the bottom.
  const anchorRef = useRef<{ key: string; offset: number } | null>(null);
  // When the last scroll event fired, so the observer does not re-anchor
  // against a reader who is mid-drag.
  const lastScrollAtRef = useRef(0);
  const pinBottom = useCallback((el: HTMLElement) => {
    nearBottomRef.current = true;
    holdTopRef.current = false; // pinning releases the reader's held position
    el.scrollTop = el.scrollHeight;
    pinnedTopRef.current = el.scrollTop;
  }, []);

  // Adopt a session's cached transcript before paint. `load()` runs in an effect,
  // i.e. after the first paint, so without this a chat opens on a frame of the
  // previous thread (or of an empty pane with a skeleton) and then snaps to the
  // real transcript — exactly the flash that reads as a visible load.
  useLayoutEffect(() => {
    const target = sessionId || initialGuessRef.current || '';
    if (!target || itemsSessionRef.current === target) return;
    itemsSessionRef.current = target;
    const cached = readChatCache(projectId, target);
    const seeded = cached?.items ?? [];
    itemsRef.current = seeded;
    setItems(seeded);
    hasOlderRef.current = cached ? !cached.complete : false;
    setHasOlderState(cached ? !cached.complete : false);
    // Rows are on screen instantly; only a session with no cached transcript has
    // to wait, and it keeps `loading` on so the empty-state copy never blinks in
    // underneath the placeholder.
    setLoading(seeded.length === 0);
    setLoadError(null);
    seededRef.current = { session: target, newest: cached?.newest ?? 0 };
    transcriptMarkRef.current = { session: target, id: cached?.newest ?? 0 };
    // A thread opens on its newest turn, whichever way the reader arrived.
    if (seeded.length > 0) {
      nearBottomRef.current = true;
      pinPendingRef.current = true;
    }
  }, [sessionId, projectId]);

  // While a generation runs server-side (it survives client disconnects),
  // poll the run status: if a run is active and we are not already streaming
  // it, attach to its live stream — the chat then behaves exactly as if we
  // had never left (thinking, tool rows, composer spinner, all live). When
  // no run is active, refresh the transcript the moment it finishes. The
  // queue/steering block syncs on the same tick so it never goes stale.
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    let timer: number | undefined;
    let sequence = 0;
    const paused = () => document.hidden || navigator.onLine === false;
    const tick = async () => {
      if (cancelled) return;
      if (paused()) {
        if (timer !== undefined) {
          window.clearTimeout(timer);
          timer = undefined;
        }
        return;
      }
      const own = ++sequence;
      // A foreground event invalidates an older in-flight tick. Only the
      // newest one may schedule the next poll, so visibility changes cannot
      // accumulate permanent polling chains.
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
      void refreshQueue();
      try {
        const st = await api.chatStatus(projectId, sessionId);
        if (cancelled || own !== sequence) return;
        setRunActive(st.running);
        // A finished run is the moment to try a live stream again: the buffering
        // may have been this turn's (a proxy timeout, a cold tunnel).
        if (!st.running) bufferedRef.current = false;
        // A return from the background has to re-check the transcript: the app
        // can be suspended for an entire run, so no tick ever sees it start.
        returnedRef.current = false;
        const mark = transcriptMarkRef.current;
        const known = mark.session === sessionId ? mark.id : 0;
        const newer = (st.lastMessageId ?? 0) > known;
        // The main connection may outlive the streaming flag: a queued
        // follow-up turn runs on the same request after its predecessor's done
        // event, and `streaming` is false between the two. Reloading while
        // that connection is still live would tear the follow-up's rows out
        // from under the events still arriving for it.
        const mainLive = mainStreamRef.current;
        // A run can be live while no stream of ours delivers it: a proxy that
        // buffers the response, a tab the OS suspended, a connection that died
        // without an error. Nothing else refreshes the transcript until the run
        // ends, so the chat sat on "Generation still running" with the rounds
        // that had already committed missing. Pick those rows up on every tick
        // instead — throttled, because the watch effect is usually attaching
        // right now and would make this a twice-a-second refetch.
        const attached = !!watchRef.current || !!mainLive || streaming;
        const staleStream = st.running && !attached && Date.now() - quietAtRef.current > 4000;
        if (newer && !attached && (!st.running || staleStream)) {
          quietAtRef.current = Date.now();
          // The server holds rows this transcript does not — a run that
          // finished while the app was away, or a write that landed just after
          // the turn's own reload. Fetch them quietly, so the transcript the
          // reader is looking at is not torn down and rebuilt for nothing.
          void load({ quiet: true });
        }
        // A queued message can outlive the run it was queued on — the provider
        // failed mid-turn, or the app was away long enough for the run to be
        // gone. It is in the store, the run is not, so start it here: the
        // server takes the oldest row and runs the rest as follow-ups, which
        // is what makes a queue survive a failure instead of vanishing.
        if (!st.running && !streamingRef.current && !mainLive && !watchRef.current) {
          const next = queuedRef.current[0];
          if (next && next.id && !resumeRef.current && resumeTriesRef.current < 3) {
            resumeRef.current = true;
            resumeTriesRef.current += 1;
            void api
              .chatQueueResume(projectId, sessionId, modelOverride, providerOverride)
              .catch(() => {
                // transient — the next tick tries again, up to three times
              })
              .finally(() => {
                resumeRef.current = false;
                void refreshQueue();
              });
          }
        }
        // A live run with nothing streaming it means the watch dropped, or never
        // attached. Nudge the watch effect, which cannot notice this by itself:
        // its dependencies are all unchanged.
        if (st.running && !streamingRef.current && !watchRef.current && !mainStreamRef.current && !resuming) {
          setWatchTick((n) => n + 1);
        }
      } catch {
        // transient — try again on the next tick
      }
      if (!cancelled && own === sequence && !paused()) timer = window.setTimeout(tick, 3000);
    };
    void tick();
    const onVisible = () => {
      if (document.hidden) return;
      // Coming back to the app: re-pin the thread to the bottom, which is where
      // a returning reader expects to be, and flag the tick to re-check the
      // transcript even if it never saw the run.
      returnedRef.current = true;
      const el = scrollRef.current;
      if (el) pinBottom(el);
      void tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
    };
  }, [projectId, sessionId, load, refreshQueue, streaming, resuming, pinBottom, modelOverride, providerOverride]);

  const [bgRunning, setBgRunning] = useState<string[]>([]);

  // A job can finish while this tab is not listening — the stream dropped, or
  // the PWA was suspended — so the done event alone can be missed and the pill
  // would keep counting it. While anything is in flight, reconcile against what
  // the server is actually running.
  useEffect(() => {
    if (!sessionId || bgRunning.length === 0) return;
    let cancelled = false;
    const reconcile = async () => {
      try {
        const res = await api.listBackground(projectId, sessionId);
        if (!cancelled) setBgRunning((res.jobs ?? []).map((j) => j.id));
      } catch {
        // Keep the current list; the next tick tries again.
      }
    };
    const timer = window.setInterval(() => void reconcile(), 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [projectId, sessionId, bgRunning.length]);
  // Background result rows carry "[Background #<shortid>:" — matches a running
  // entry started earlier in this session.
  const clearFinishedBg = (text: string | undefined) => {
    if (!text) return;
    const m = text.match(/\[Background #([0-9a-z]+):/);
    if (m) setBgRunning((prev) => prev.filter((id) => id !== m[1]));
  };

  // Load the agent-maintained todo list for this project.
  useEffect(() => {
    api
      .getTodos(projectId)
      .then((r) => setTodos(r.todos))
      .catch(() => {
        // no todos yet — leave the panel hidden
      });
  }, [projectId]);

  // Load the project file list and enabled skills for @/# completion and tag
  // validation (only real entries get pill-highlighted).
  useEffect(() => {
    let active = true;
    api
      .listAllFiles(projectId)
      .then((r) => {
        if (active) setFileList(r.entries.map((e) => e.path));
      })
      .catch(() => {});
    api
      .getSettings()
      .then((s) => {
        if (active) {
          setSkillList(
            (s.skills ?? [])
              .filter((x) => x.enabled)
              .map((x) => ({ name: x.name, hint: x.description || x.author })),
          );
          setCurrency(s.llm?.currency ?? 'USD');
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [projectId]);

  const validTag = useMemo(() => {
    const files = new Set(fileList);
    const skills = new Set(skillList.map((s) => s.name));
    return (tag: string) => (tag[0] === '@' ? files.has(tag.slice(1)) : skills.has(tag.slice(1)));
  }, [fileList, skillList]);

  // The most recent screenshot in the thread. An assistant summary can embed it
  // with the `v1-screenshot` token the screenshot tool advertises.
  const latestScreenshot = useMemo(() => {
    let latest: string | null = null;
    const scanAtts = (atts?: AttachmentView[]) => {
      if (!atts) return;
      for (const a of atts) {
        if (a.kind === 'image' && a.url) latest = a.url;
      }
    };
    for (const it of items) {
      if (it.kind === 'tool') {
        scanAtts(it.attachments);
        continue;
      }
      if (it.kind !== 'msg') continue;
      scanAtts(it.attachments);
      if (it.toolCalls) {
        for (const tc of it.toolCalls) scanAtts(tc.attachments);
      }
      if (it.toolResults) {
        for (const tr of it.toolResults) scanAtts(tr.attachments);
      }
    }
    return latest;
  }, [items]);
  const resolveImage = useCallback(
    (src: string) => (src === 'v1-screenshot' ? latestScreenshot : null),
    [latestScreenshot],
  );

  const [showJump, setShowJump] = useState(false);
  // Minimap: a dot strip with one dot per viewport "screen" of the thread
  // (messages are grouped by the screen their top falls into), so the strip
  // stays short on long threads and dots remain circles. The dot for the
  // message nearest the viewport top is lit, and dragging along the strip
  // scrubs. It fades out on any interaction outside the strip or its toggle.
  const [mapOpen, setMapOpen] = useState(false);
  const [buckets, setBuckets] = useState<{ key: string; start: number }[]>([]);
  const [currentDot, setCurrentDot] = useState(-1);
  const [dotSize, setDotSize] = useState(10);
  const stripRef = useRef<HTMLDivElement>(null);
  const bucketRef = useRef<{ key: string }[]>([]);
  const updateCurrent = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const keys: string[] = [];
    const tops: number[] = [];
    for (const it of itemsRef.current) {
      if (it.kind !== 'msg' || it.role !== 'user') continue;
      keys.push(it.key);
      const row = el.querySelector(`[data-msg-key="${CSS.escape(it.key)}"]`) as HTMLElement | null;
      tops.push(row ? row.offsetTop : -1);
    }
    if (keys.length === 0) {
      setBuckets([]);
      setCurrentDot(-1);
      return;
    }
    // Group messages by the viewport bucket their top falls into.
    const h = Math.max(1, el.clientHeight);
    const grouped: { key: string; start: number }[] = [];
    const dotOf: number[] = [];
    let lastBucket = -1;
    for (let i = 0; i < keys.length; i++) {
      const b = tops[i] >= 0 ? Math.floor(tops[i] / h) : 0;
      if (b !== lastBucket) {
        lastBucket = b;
        grouped.push({ key: keys[i], start: i });
      }
      dotOf.push(grouped.length - 1);
    }
    const stripH = stripRef.current?.clientHeight ?? 0;
    // Keep the dots at their full size (10px) while they fit with the 8px gap
    // (gap-2 on the strip column). Past that point the oldest messages are
    // dropped from the strip instead of shrinking the dots to nothing: the
    // minimap is a way to find the recent part of a long thread, and a column of
    // invisible specks (or a strip that overflows its box) is not.
    const DMAX = 10;
    const DMIN = 6;
    const GAP = 8;
    const PAD = 24; // bottom-4 + top-4 on the strip
    const fits = stripH > 0 ? Math.max(1, Math.floor((stripH - PAD + GAP) / (DMIN + GAP))) : grouped.length;
    const hidden = Math.max(0, grouped.length - fits);
    const visible = hidden > 0 ? grouped.slice(hidden) : grouped;
    // Only the drawn dots are reachable: scrubbing maps the pointer onto this
    // list, so the strip covers the same stretch of the thread the dots show
    // instead of the entire history.
    bucketRef.current = visible;
    const n = visible.length;
    setBuckets(visible);
    setDotSize(Math.min(DMAX, Math.max(DMIN, (stripH - PAD - (n - 1) * GAP) / n)));
    // The dot for the message nearest the viewport top is lit; at the very
    // bottom the last message can sit below the tracking line — light its
    // dot anyway.
    const nearBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
    let currentIdx = 0;
    for (let i = 0; i < keys.length; i++) {
      if (nearBottom || (tops[i] >= 0 && tops[i] <= el.scrollTop + 80)) currentIdx = i;
    }
    // dotOf indexes into the full bucket list; the strip now starts `hidden`
    // dots later, so shift it to point at the dot on screen.
    setCurrentDot(Math.max(-1, dotOf[currentIdx] - hidden));
  }, []);
  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    // A pin's own scroll event moves down; only a scrollTop that moved up is
    // the user leaving the bottom. Tracking the direction keeps the jump
    // button honest even when content grew after the last pin and left the
    // pinned anchor stale — which used to make the user scroll far up before
    // the button appeared.
    const scrolledUp = el.scrollTop < prevTopRef.current - 1;
    if (scrolledUp) lastUpScrollRef.current = Date.now();
    prevTopRef.current = el.scrollTop;
    lastScrollAtRef.current = Date.now();
    // A swipe well above the last pin holds a silent "don't pin me" flag while
    // content keeps streaming: pauses between touch swipes outlast the
    // 250ms window, and a paused reader was still dragged back to the bottom.
    // Coming back into pin range clears it again.
    if (el.scrollTop < pinnedTopRef.current - 80) holdTopRef.current = true;
    else if (el.scrollTop >= pinnedTopRef.current - 4) holdTopRef.current = false;
    // Still near the bottom, or at/below where we last pinned — so the event is
    // ours, or the user heading further down. Either way, keep following.
    const stuck = gap < 80 || el.scrollTop >= pinnedTopRef.current - 4;
    nearBottomRef.current = stuck;
    // Record (or drop) the reading anchor with every scroll event while away
    // from the bottom. Both rects must come from the same frame, so the two
    // getBoundingClientRect calls run together after the class read above.
    if (stuck) {
      anchorRef.current = null;
    } else if (!document.hidden) {
      const boxRect = el.getBoundingClientRect();
      const probe = document
        .elementsFromPoint(boxRect.left + boxRect.width / 2, boxRect.top + 48)
        .find(
          (e): e is HTMLElement =>
            e instanceof Element && !!e.closest('[data-msg-key]') && el.contains(e.closest('[data-msg-key]') as Node),
        );
      const row = probe ? (probe.closest('[data-msg-key]') as HTMLElement | null) : null;
      const key = row?.getAttribute('data-msg-key') ?? '';
      anchorRef.current = row && key ? { key, offset: row.getBoundingClientRect().top - boxRect.top } : null;
    }
    if (gap < 24) setShowJump(false);
    else if (scrolledUp) setShowJump(true);
    if (mapOpen) updateCurrent();
    // Reaching the top pulls in the page above, so a long chat fills in as the
    // reader scrolls back through it instead of blocking on one big response.
    if (el.scrollTop < 200) void loadOlder();
  }, [mapOpen, updateCurrent, loadOlder]);
  useEffect(() => {
    if (!mapOpen) return;
    const raf = requestAnimationFrame(updateCurrent);
    return () => cancelAnimationFrame(raf);
  }, [items, mapOpen, updateCurrent]);
  // Fade out on interaction anywhere else (capture, so it fires before the
  // target's own handler). The toggle button and the strip itself are exempt.
  useEffect(() => {
    if (!mapOpen) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (stripRef.current?.contains(t)) return;
      if (t instanceof Element && t.closest('[data-map-toggle]')) return;
      setMapOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [mapOpen]);
  const jumpTo = useCallback((key: string, smooth = true) => {
    const sc = scrollRef.current;
    const row = sc?.querySelector(`[data-msg-key="${CSS.escape(key)}"]`) as HTMLElement | null;
    if (!sc || !row) return;
    // block:'start' would park the message under the top fade — leave room.
    sc.scrollTo({ top: Math.max(0, row.offsetTop - 72), behavior: smooth ? 'smooth' : 'auto' });
  }, []);
  // Scrubbing: map a pointer Y on the strip to a dot (screen bucket) and jump
  // to that bucket's first message.
  const scrubTo = useCallback(
    (clientY: number) => {
      const rect = stripRef.current?.getBoundingClientRect();
      const buckets = bucketRef.current;
      if (!rect || buckets.length === 0) return;
      const ratio = Math.min(0.999, Math.max(0, (clientY - rect.top) / rect.height));
      jumpTo(buckets[Math.floor(ratio * buckets.length)].key, false);
    },
    [jumpTo],
  );
  const jumpToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Re-engage the sticky zone so streaming keeps pinning after the jump. The
    // anchor is where we start from, not the target: a smooth scroll only moves
    // down, so every event it fires has to count as "not moved up".
    nearBottomRef.current = true;
    pinnedTopRef.current = el.scrollTop;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    // Images and late layout shifts can grow scrollHeight — re-pin once the
    // smooth scroll settles so we land on the true bottom.
    window.setTimeout(() => {
      const el2 = scrollRef.current;
      if (el2 && nearBottomRef.current) pinBottom(el2);
    }, 350);
  }, [pinBottom]);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !nearBottomRef.current) return;
    const pin = () => {
      if (nearBottomRef.current) pinBottom(el);
    };
    pin();
    // scrollHeight can keep growing after new content (images, async layout)
    // — re-pin over a short window so loads and streams land on the true bottom.
    const raf = requestAnimationFrame(pin);
    const timers = [100, 300, 600].map((ms) => setTimeout(pin, ms));
    return () => {
      cancelAnimationFrame(raf);
      timers.forEach(clearTimeout);
    };
  }, [items, pinBottom]);

  // Opening the keyboard shrinks the visual viewport and the browser scrolls
  // the focused composer into view, which drags the transcript up slightly
  // even when the reader is pinned to the bottom. Re-pin when the viewport
  // changes size and the reader was at the bottom.
  const [viewportH, setViewportH] = useState(
    () => window.visualViewport?.height ?? window.innerHeight,
  );
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const onResize = () => setViewportH(vv.height);
    vv.addEventListener('resize', onResize);
    return () => vv.removeEventListener('resize', onResize);
  }, []);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !nearBottomRef.current) return;
    const pin = () => {
      if (nearBottomRef.current) pinBottom(el);
    };
    // The browser's own scrollIntoView for the focused field settles over a
    // few frames, and Android can report the resize before finishing it —
    // re-pin on a short window so we land on (and stay on) the true bottom.
    pin();
    const raf = requestAnimationFrame(pin);
    const timers = [100, 250, 400, 700].map((ms) => setTimeout(pin, ms));
    return () => {
      cancelAnimationFrame(raf);
      timers.forEach(clearTimeout);
    };
  }, [viewportH, pinBottom]);

  // Keep the snapshot in step with what is on screen. Without this, a chat left
  // while it was still settling came back to whatever an earlier load happened
  // to write — or to nothing at all, which is the blank the reader saw.
  // Debounced: a streaming turn changes rows many times a second and the cache
  // is read once, on the way back in.
  useEffect(() => {
    if (!sessionId || items.length === 0) return;
    const t = window.setTimeout(() => {
      writeChatCache(projectId, sessionId, itemsRef.current, !hasOlderRef.current);
    }, 800);
    return () => window.clearTimeout(t);
  }, [items, sessionId, projectId]);

  // Leaving the chat (another project, another session, a closed tab) keeps the
  // rows that were on screen, so coming back paints them before anything is
  // fetched. `itemsSessionRef` pairs the rows with the session they belong to,
  // which is not necessarily the selected one by the time this runs.
  useEffect(() => {
    return () => {
      const forSession = itemsSessionRef.current;
      if (forSession && itemsRef.current.length > 0) {
        writeChatCache(projectId, forSession, itemsRef.current, !hasOlderRef.current);
      }
    };
  }, [projectId]);

  // Sending is a statement that the reader wants to watch the answer, so the
  // transcript follows from here even if they had scrolled up to reread.
  const stickToBottom = useCallback(() => {
    nearBottomRef.current = true;
    pinPendingRef.current = true;
    const el = scrollRef.current;
    if (el) pinBottom(el);
  }, [pinBottom]);

  // The transcript can change height without its row list changing: a finished
  // turn's tool calls fold away, a new run unfolds them again, an image or a
  // diagram finishes laying out, a code block re-renders. None of those touched
  // `items`, so no pin ran and the reader was left a screen or two above the
  // bottom — the jump they saw on send was a turn unfolding. Watching the
  // content box itself keeps a reader who is following the thread at the
  // bottom, whatever grew.
  // The box it watches only exists once there is a row to show, so the observer
  // is attached when the first one appears, not just on mount.
  const hasRows = items.length > 0;
  useEffect(() => {
    const box = scrollRef.current;
    const content = contentRef.current;
    if (!box || !content || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (!nearBottomRef.current) {
        // The reader is away from the bottom, so growth at the bottom never
        // moved them — but growth ABOVE the viewport does: with
        // overflow-anchor:none an image decoding or a diagram finishing
        // layout in an older row silently shifts every visible row down,
        // sliding the reader up over history. Re-anchor to what they were
        // looking at instead. Skipped while they are mid-drag, and no-ops
        // when the change was below the viewport (delta 0).
        const anchor = anchorRef.current;
        if (!anchor || Date.now() - lastScrollAtRef.current < 250) return;
        const boxRect = box.getBoundingClientRect();
        const row = box.querySelector(
          `[data-msg-key="${CSS.escape(anchor.key)}"]`,
        ) as HTMLElement | null;
        if (!row) {
          anchorRef.current = null;
          return;
        }
        const delta = row.getBoundingClientRect().top - boxRect.top - anchor.offset;
        if (Math.abs(delta) > 1) box.scrollTop = Math.max(0, box.scrollTop + delta);
        return;
      }
      // Their own scroll wins for a moment, so a finger dragging up is never
      // yanked back down by a row finishing its layout.
      if (holdTopRef.current || Date.now() - lastUpScrollRef.current < 250) return;
      pinBottom(box);
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, [pinBottom, hasRows]);

  // The textarea's own text is transparent: the visible text is the echo layer
  // behind it. The two scroll independently, so copy the textarea's scroll
  // offsets into the echo after anything that can scroll it — otherwise the
  // caret row slides out of the visible box and the user cannot see what they
  // are typing.
  const syncComposer = useCallback(() => {
    const el = taRef.current;
    const echo = echoRef.current;
    if (!el || !echo) return;
    echo.scrollTop = el.scrollTop;
    echo.scrollLeft = el.scrollLeft;
  }, []);

  // Auto-grow the input textarea (full height while expanded on mobile).
  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    if (expanded) {
      el.style.height = '100%';
      el.focus();
      return;
    }
    // Resetting the height to measure reflows the box and drops scrollTop back
    // to 0, which hides the row the caret is on. Remember whether the caret was
    // at the end and pin the box there again after the resize.
    const atEnd = el.selectionStart === el.value.length && el.selectionEnd === el.value.length;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
    if (atEnd) el.scrollTop = el.scrollHeight;
    syncComposer();
    const raf = requestAnimationFrame(syncComposer);
    return () => cancelAnimationFrame(raf);
  }, [input, expanded, syncComposer]);

  const finish = useCallback(() => {
    flushStream();
    setStreaming(false);
    abortRef.current = null;
    assistantKeyRef.current = null;
    // A run that ended mid-pair (stop button, error, a stream cut) leaves its
    // open tool_start key behind; the next run's tool_end for the same tool
    // would pop that stale key and finish a card from the previous turn — or,
    // finding the card gone, append an orphan card after the turn's summary.
    // Drop the stack with the rest of the run's state.
    toolStackRef.current = {};
    setPermPrompt(null);
    setAskPrompt(null);
    update((prev) =>
      prev.map((it) => (it.kind === 'msg' && it.streaming ? { ...it, streaming: false } : it)),
    );
    // Runs create/edit project files — refresh the list behind @-completion
    // and tag validation.
    api
      .listAllFiles(projectId)
      .then((r) => setFileList(r.entries.map((e) => e.path)))
      .catch(() => {});
  }, [update, flushStream, projectId]);

  const handleEvent = useCallback(
    (ev: ChatEvent) => {
      // A late event from a previous session (the stream outlived a switch
      // or a queued follow-up fired after we moved on) must not touch the
      // current session's transcript.
      if (sessionIdRef.current !== sessionId) return;
      // The turn is alive: whatever happens next, the message that started it
      // has been recorded, so a later failure must not put it back in the
      // composer.
      turnAliveRef.current = true;
      // The replayed prefix of a watch connection ends here: converge on the
      // persisted transcript. Everything the replay drew (in-flight rounds
      // included) is either already in the store or now folded in, so this
      // clear instead of duplicate is what a turn watched from the middle
      // shows when it is over — without waiting for its own done event.
      // Frames of a watch connection that are its replay of the run so far. A
      // replayed `done` is not news: the turn ended before this client
      // attached (or it is a turn of a run that is still going), and notifying
      // for it is what stacked "finished" alerts on a chat that was still
      // working — every one of them naming a turn that had already ended.
      const replaying = ev.type !== 'replay_count' && replayLeftRef.current > 0;
      if (replaying) {
        replayLeftRef.current--;
        if (replayLeftRef.current === 0) void load({ quiet: true });
      }
      // Anything that is not more stream text must see the buffered text
      // applied first: a tool row, a done event or an error has to land after
      // the words that preceded it, not before them.
      if (ev.type !== 'delta' && ev.type !== 'reasoning') flushStream();
      switch (ev.type) {
        case 'replay_count': {
          replayLeftRef.current = ev.count ?? 0;
          break;
        }
        case 'reasoning': {
          let k = assistantKeyRef.current;
          if (!k) {
            k = `s${++counterRef.current}`;
            assistantKeyRef.current = k;
            const nk = k;
            update((prev) => {
              // A new thinking block starts a new round — collapse the
              // previous assistant message's block so only the live one is
              // open.
              let prevKey: string | null = null;
              for (let i = prev.length - 1; i >= 0; i--) {
                const it = prev[i];
                if (it.kind === 'msg' && it.role === 'assistant') {
                  prevKey = it.key;
                  break;
                }
              }
              return [
                ...prev.map((it) =>
                  it.kind === 'msg' && it.role === 'assistant'
                    ? { ...it, reasoningCollapsed: it.key === prevKey ? true : it.reasoningCollapsed, streaming: false }
                    : it,
                ),
                {
                  kind: 'msg',
                  key: nk,
                  role: 'assistant',
                  content: '',
                  reasoning: ev.text,
                  sentAt: Date.now(),
                  streaming: true,
                  afterId: newestId(prev),
                },
              ];
            });
          } else {
            queueStream('reasoning', k, ev.text, ev.replace);
          }
          break;
        }
        case 'user_message': {
          const id = ev.messageId ?? 0;
          if (id <= 0) break;
          const key = String(id);
          update((prev) => {
            let syntheticIdx = -1;
            for (let i = prev.length - 1; i >= 0; i--) {
              const it = prev[i];
              if (it.kind === 'msg' && it.role === 'user' && /^u\d+$/.test(it.key)) {
                syntheticIdx = i;
                break;
              }
            }
            if (syntheticIdx === -1) return prev;
            if (prev.some((it, idx) => idx !== syntheticIdx && it.key === key)) {
              return prev.filter((_, idx) => idx !== syntheticIdx);
            }
            return prev.map((it, idx) =>
              idx === syntheticIdx && it.kind === 'msg'
                ? {
                    ...it,
                    key,
                    afterId: undefined,
                    attachments: it.attachments?.map((a, i) => ({
                      ...a,
                      url: a.url ?? messageAttachmentUrl(projectId, key, i),
                    })),
                  }
                : it,
            );
          });
          break;
        }
        case 'delta': {
          let k = assistantKeyRef.current;
          if (!k) {
            k = `s${++counterRef.current}`;
            assistantKeyRef.current = k;
            const nk = k;
            update((prev) => [
              // The final text starts a new round — close any thinking block
              // that's still open from the previous one.
              ...prev.map((it) =>
                it.kind === 'msg' && it.role === 'assistant'
                  ? { ...it, reasoningCollapsed: it.key === nk ? it.reasoningCollapsed : true, streaming: false }
                  : it,
              ),
              {
                kind: 'msg',
                key: nk,
                role: 'assistant',
                content: ev.replace ? ev.text : '',
                sentAt: Date.now(),
                streaming: true,
                afterId: newestId(prev),
              },
            ]);
          }
          queueStream('text', k, ev.text, ev.replace);
          break;
        }
        // The child conversation id for a running delegate, so its transcript
        // can be opened before the delegate tool returns.
        case 'delegate_started': {
          const stack = toolStackRef.current['delegate'] ?? [];
          const key = stack[stack.length - 1];
          if (key) {
            update((prev) =>
              prev.map((it) =>
                it.kind === 'tool' && it.key === key ? { ...it, delegateId: ev.detail } : it,
              ),
            );
          }
          break;
        }
        // The watch connection replays the run's event history (deltas,
        // reasoning, tool calls, side effects) then live events — the same
        // stream a client that stayed on the page receives, so there is no
        // separate snapshot path.
        case 'tool_start': {
          assistantKeyRef.current = null;
          // A tool call begins after the previous round — close any thinking
          // block still open from it and mark its assistant row settled so a
          // mid-turn quiet reload cannot treat an earlier round as still
          // streaming and sort it below newer persisted rows.
          const key = `t${++counterRef.current}`;
          (toolStackRef.current[ev.name] ||= []).push(key);
          update((prev) => [
            ...prev.map((it) =>
              it.kind === 'msg' && it.role === 'assistant'
                ? { ...it, reasoningCollapsed: true, streaming: false }
                : it,
            ),
            {
              kind: 'tool',
              key,
              name: ev.name,
              call: ev.detail,
              detail: ev.detail,
              running: true,
              afterId: newestId(prev),
            },
          ]);
          break;
        }
        case 'tool_end': {
          if (ev.name === 'ask_user') {
            // The question block already shows the answers optimistically on
            // confirm; fold the persisted confirmation in here. A failed ask
            // (timeout, cancel) stops showing the answer controls. If the
            // question_request never replaced the bare tool row (a reconnect
            // or timeout), convert that row into the ask block so it does not
            // fall through to the raw-JSON tool renderer.
            const ans = ev.detail ? askResultOf(ev.detail) : undefined;
            const hasAns = (ans?.answers.length ?? 0) > 0;
            const stack = toolStackRef.current['ask_user'] ?? [];
            const pendingKey = stack.pop();
            update((prev) => {
              if (prev.some((it) => it.kind === 'ask')) {
                return prev.map((it) =>
                  it.kind === 'ask'
                    ? hasAns
                      ? { ...it, result: ans }
                      : !ev.ok
                        ? { ...it, failed: true }
                        : it
                    : it,
                );
              }
              if (pendingKey) {
                return prev.map((it) =>
                  it.kind === 'tool' && it.key === pendingKey
                    ? {
                        kind: 'ask' as const,
                        key: it.key,
                        questions: askQuestions(it.call ?? it.detail),
                        result: hasAns ? ans : undefined,
                        failed: !hasAns && !ev.ok,
                      }
                    : it,
                );
              }
              return prev;
            });
            break;
          }
          if (ev.name === 'restart_preview' && ev.ok) restartRef.current();
          const stack = toolStackRef.current[ev.name];
          const key = stack?.pop();
          if (key) {
            update((prev) =>
              prev.map((it) =>
                it.kind === 'tool' && it.key === key
                  ? {
                      ...it,
                      running: false,
                      ok: ev.ok,
                      detail: ev.detail || it.detail,
                      display: ev.display ?? it.display,
                    }
                  : it,
              ),
            );
          } else {
            // tool_start was never seen (an event lost by an older server
            // build, or a stream that died mid-pair): the result still gets
            // its card, but before any trailing tool/ask cluster rather than
            // unconditionally at the end — plainer appends are what put
            // result cards below a turn summary that had already rendered.
            const card: ToolItem = {
              kind: 'tool',
              key: `t${++counterRef.current}`,
              name: ev.name,
              detail: ev.detail,
              display: ev.display,
              running: false,
              ok: ev.ok,
            };
            update((prev) => {
              let idx = prev.length;
              while (
                idx > 0 &&
                (prev[idx - 1].kind === 'tool' || prev[idx - 1].kind === 'ask')
              ) {
                idx--;
              }
              if (idx === prev.length) return [...prev, card];
              const next = [...prev];
              next.splice(idx, 0, card);
              return next;
            });
          }
          break;
        }
        case 'todos': {
          setTodos(ev.todos);
          break;
        }
        case 'memories': {
          onMemoriesRef.current?.(ev.memories);
          break;
        }
        case 'permission_request': {
          setPermPrompt({ requestId: ev.requestId, tool: ev.tool, detail: ev.detail });
          break;
        }
        case 'project_renamed': {
          onProjectRename?.(ev.text ?? '');
          break;
        }
        case 'session_renamed': {
          const name = ev.text ?? '';
          setSessions((prev) => prev.map((s) => (s.id === sessionIdRef.current ? { ...s, name } : s)));
          onSessionName?.(name);
          break;
        }
        case 'question_request': {
          const questions: AskQuestionView[] =
            ev.questions && ev.questions.length > 0
              ? ev.questions.map((q) => ({
                  question: q.question,
                  options: askOptionViews(q.options),
                  multi: q.multi === true,
                }))
              : [{ question: ev.text ?? '', options: askOptionViews(ev.options) }];
          setAskPrompt({ requestId: ev.requestId, questions });
          // Replace the bare ask_user tool row with the inline question block.
          const stack = toolStackRef.current['ask_user'] ?? [];
          const key = stack[stack.length - 1];
          if (key) {
            toolStackRef.current['ask_user'] = stack.filter((k) => k !== key);
            const askKey = key;
            update((prev) => {
              const idx = prev.findIndex((it) => it.kind === 'tool' && it.key === askKey);
              if (idx === -1) return prev;
              const next = [...prev];
              next[idx] = { kind: 'ask', key: askKey, questions };
              return next;
            });
          }
          // A user question lands after the previous round — close any
          // thinking block still open from it and mark that round settled.
          update((prev) =>
            prev.map((it) =>
              it.kind === 'msg' && it.role === 'assistant'
                ? { ...it, reasoningCollapsed: true, streaming: false }
                : it,
            ),
          );
          // The turn is blocked until this question is answered, so notify —
          // the user may have walked away while the agent was still working.
          if (!replaying) {
            void notifyAsk(
              projectId,
              sessionId,
              projectName,
              questions.map((q) => q.question),
            );
          }
          break;
        }
        case 'background_started': {
          // A detached command was dispatched — show it in the running pill
          // until it finishes. Short ids match what the tasks modal shows.
          const id = (ev.text ?? '').slice(0, 8);
          if (id) setBgRunning((prev) => (prev.includes(id) ? prev : [...prev, id]));
          break;
        }
        case 'background_done': {
          // The command stopped (finished or cancelled) — drop it from the
          // pill. Without this the badge counted every job ever started.
          const id = (ev.text ?? '').slice(0, 8);
          if (id) setBgRunning((prev) => prev.filter((x) => x !== id));
          break;
        }
        case 'info': {
          setLocalStatus(ev.text);
          break;
        }
        case 'notice': {
          // A block the transcript keeps (a compaction). Appended like any other
          // row, keyed by its persisted id, so a reload replaces it in place
          // instead of showing it twice.
          const id = ev.messageId ?? 0;
          // The notice closes the round in flight: it is persisted now, and the
          // server writes the text it had already streamed ahead of it, so
          // whatever the model says next belongs to a new row BELOW it. Keeping
          // the old row open glued that text above the notice, which is the
          // order the reader then saw until a reload.
          assistantKeyRef.current = null;
          update((prev) => [
            ...prev.map((it) =>
              it.kind === 'msg' && it.role === 'assistant'
                ? { ...it, reasoningCollapsed: true, streaming: false }
                : it,
            ),
            {
              kind: 'msg',
              key: id > 0 ? String(id) : `n${++counterRef.current}`,
              role: 'assistant',
              content: ev.text,
              notice: true,
              sentAt: Date.now(),
              afterId: id > 0 ? undefined : newestId(prev),
            },
          ]);
          break;
        }
        case 'context': {
          // A per-round context fill from the server — move the ring live while
          // the turn runs, keeping the budget from the last full fetch.
          const used = ev.usage?.context ?? 0;
          if (used > 0) setCtx((prev) => (prev ? { ...prev, used } : prev));
          break;
        }
        case 'done': {
          const doneAssistantKey = assistantKeyRef.current;
          assistantKeyRef.current = null;
          const more = ev.more === true;
          update((prev) =>
            prev.map((it) => {
              if (!more && it.kind === 'tool' && it.running) {
                return { ...it, running: false };
              }
              if (it.kind !== 'msg' || it.role !== 'assistant') return it;
              const isFinal = doneAssistantKey !== null && it.key === doneAssistantKey;
              return {
                ...it,
                reasoningCollapsed: true,
                streaming: false,
                ...(isFinal && ev.usage
                  ? {
                      usage: ev.usage,
                      elapsedMs:
                        turnStartRef.current > 0 ? Date.now() - turnStartRef.current : undefined,
                    }
                  : {}),
              };
            }),
          );
          // A message queued (or steered but unconsumed) while this turn ran
          // becomes a follow-up turn on this same stream: the run is not over, so
          // neither the alert nor the composer's idle state may say it is.
          if (!more) {
            if (!replaying) {
              void notifyTurnDone(projectId, sessionId, projectName, sessionNameRef.current);
            }
            // The live event notified — remember the durable row id so the
            // reconnect load() path does not notify a second time. Synthetic
            // sN/eN keys can never match the numeric ids in a fetched row.
            if (ev.messageId && ev.messageId > 0) {
              const doneKey = String(ev.messageId);
              lastNotifiedRef.current = doneKey;
              try { localStorage.setItem(notifiedKey, doneKey); } catch {}
            }
          }
          void loadContext(true); // bypass the cache: usage changed this turn
          void loadUsage(true); // the turn just spent some of the allowance
          setAskPrompt(null); // the turn ended — no question can be pending
          setSteering([]); // the turn ended — nothing is pending injection
          setLocalStatus(null); // drop the transient info notice (e.g. continuation)
          void refreshQueue(); // queued messages drained into follow-up turns
          if (more) {
            setRunActive(true);
            break;
          }
          // Mark the stream finished BEFORE `load({ quiet: true })` so
          // `withLiveTail` sees `turnActive === false` and drops any leftover
          // synthetic `tN` / `sN` rows in favor of the persisted transcript.
          finish();
          void load({ quiet: true });
          break;
        }
        case 'error': {
          update((prev) => [
            ...prev,
            {
              kind: 'msg',
              key: `e${++counterRef.current}`,
              role: 'error',
              content: ev.error,
              sentAt: Date.now(),
              afterId: newestId(prev),
            },
          ]);
          if (!replaying) {
            void notifyTurnError(projectId, sessionId, projectName, sessionNameRef.current);
          }
          if (ev.messageId && ev.messageId > 0) {
            const errorKey = String(ev.messageId);
            lastNotifiedRef.current = errorKey;
            try { localStorage.setItem(notifiedKey, errorKey); } catch {}
          }
          setAskPrompt(null);
          setSteering([]);
          setLocalStatus(null);
          void refreshQueue();
          void load({ quiet: true });
          finish();
          break;
        }
        case 'injected_message': {
          // The agent added a user message mid-turn (a screenshot from the
          // screenshot_app tool) — fold screenshots directly into the
          // screenshot_app tool card; steered and background rows render in
          // the transcript flow.
          const id = ev.messageId ?? 0;
          clearFinishedBg(ev.text);
          // Match the landed row to the steer that produced it. An attachment-
          // only steer has no text to compare, so fall back to the first pending
          // entry with the same file count — it is the only one it can be.
          const pending = steeringRef.current.find((s) =>
            ev.text
              ? s.text === ev.text
              : s.text === '' && (s.attachments?.length ?? 0) === (ev.attachments?.length ?? 0),
          );
          // The event carries the same marker the row is persisted with, so a
          // live row is styled by who wrote it — the screenshot caption the
          // harness emits has no `tool` hint, and guessing from one is what put
          // it on the reader's side until the next reload.
          const marker = markerName(
            ev.toolJson ?? (ev.tool === 'steer' || ev.tool === 'agent' || ev.tool === 'background' ? ev.tool : ''),
          );
          const background = marker === 'background';
          // Styling comes from the marker the server persisted, never from
          // whether a pending steer happened to match: a row that carried both
          // readings used to render as the agent's and lose its badge.
          const steered = marker === 'steer';
          const injected = !writtenByUser(marker) && !background;
          if (pending) setSteering((prev) => prev.filter((s) => s.id !== pending.id));
          const atts = ev.attachments?.map((a, i) => ({
            ...a,
            url: id > 0 ? messageAttachmentUrl(projectId, String(id), i) : undefined,
          }));
          if (injected) {
            update((prev) => {
              const next = prev.map((it) =>
                it.kind === 'msg' && it.role === 'assistant'
                  ? { ...it, reasoningCollapsed: true }
                  : it,
              );
              if (!foldScreenshotIntoItems(next, atts) && atts && atts.length > 0) {
                next.push({
                  kind: 'tool',
                  key: id > 0 ? String(id) : `t${++counterRef.current}`,
                  name: 'screenshot_app',
                  call: '{}',
                  detail: '{"ok":true}',
                  running: false,
                  ok: true,
                  attachments: atts,
                  afterId: id > 0 ? undefined : newestId(prev),
                });
              }
              return next;
            });
            break;
          }
          // The injected message ends the round in flight: the server persisted
          // the text it had already streamed ahead of this row, so the model's
          // next words belong to a row BELOW it. Leaving the open row as the
          // target appended them above the user's message instead — the message
          // then sat at the bottom with the reply it started continuing above it.
          assistantKeyRef.current = null;
          update((prev) => [
            // A steered/background message closes any thinking block that was
            // still open from the previous round. As with a tool call, this
            // includes a message still marked `streaming`.
            ...prev.map((it) =>
              it.kind === 'msg' && it.role === 'assistant'
                ? { ...it, reasoningCollapsed: true, streaming: false }
                : it,
            ),
            {
              kind: 'msg',
              key: id > 0 ? String(id) : `i${++counterRef.current}`,
              role: 'user',
              content: ev.text ?? '',
              steered,
              injected: false,
              background,
              sentAt: Date.now(),
              afterId: id > 0 ? undefined : newestId(prev),
              attachments: atts,
            },
          ]);
          break;
        }
      }
    },
    [update, queueStream, flushStream, finish, projectId, sessionId, projectName, loadContext, refreshQueue, load, onProjectRename],
  );

  useEffect(() => {
    handleEventRef.current = handleEvent;
  }, [handleEvent]);

  // Returning to a running chat: subscribe to the run's live stream. The hub
  // replays its event history so the attach continues the stream exactly
  // where it was; the stream ends when the run does. The effect deliberately does not depend on `streaming`
  // or `handleEvent` — the watch sets streaming itself and must not abort its
  // own stream when that state flips (refs keep both current). The run is
  // re-checked at attach time so a turn we just streamed ourselves (whose
  // runActive state is still settling) never triggers a spurious watch.
  useEffect(() => {
    if (!sessionId || !runActive || streamingRef.current || mainStreamRef.current || resuming) return;
    // A transport that buffers the body buffers this stream too; the status poll
    // drives the chat instead (see bufferedRef).
    if (bufferedRef.current) return;
    if (watchRef.current) return; // already attached
    let cancelled = false;
    let retry: number | undefined;
    let ctrl: AbortController | null = null;
    void api.chatStatus(projectId, sessionId).then((st) => {
      if (cancelled || !st.running) return;
      ctrl = new AbortController();
      const active = ctrl;
      // The replay re-streams everything from the ring's head. The turn's
      // previous client-side state — the live assistant row a cut stream left
      // open, tool_start keys pending their tool_end — must go: replayed
      // deltas appending into a dead key drew a phantom duplicate of the
      // round, and a replayed tool_end pairing with a stale key marked a card
      // from before the drop as finished in the wrong place.
      toolStackRef.current = {};
      assistantKeyRef.current = null;
      replayLeftRef.current = 0; // the replay_count marker sets it again
      watchRef.current = active;
      setStreaming(true);
      void (async () => {
        try {
          await watchChat(projectId, sessionId, handleEventRef.current, active.signal);
        } catch (e) {
          // Connection drop — handled by the re-check below. A buffered transport
          // (see BufferedStreamError) is not a drop: this stream will never
          // deliver, so the status poll takes over instead of re-attaching.
          if (e instanceof BufferedStreamError) bufferedRef.current = true;
        }
        // The stream resolves on a mid-stream drop just as it does on a clean
        // end, so its own outcome cannot say which happened. Ask the server: a
        // run that is still live means the connection died and has to be
        // re-attached.
        let stillRunning = false;
        try {
          stillRunning = (await api.chatStatus(projectId, sessionId)).running;
        } catch {
          stillRunning = true; // status unreachable — assume the run is live
        }
        if (cancelled) return; // a newer attach owns this state now
        if (watchRef.current === active) watchRef.current = null;
        // A stream that died inside its replay leaves the counter half
        // counted; a later main-stream event must not spend it.
        replayLeftRef.current = 0;
        setStreaming(false);
        if (stillRunning) void load();
        // Nothing else re-runs this effect — its dependencies are unchanged —
        // so a dropped watch reconnects itself. The delay keeps an attach that
        // keeps failing from spinning. A buffering transport is not retried: the
        // poll drives the chat until the run ends (see bufferedRef).
        if (stillRunning && !bufferedRef.current) {
          retry = window.setTimeout(() => setWatchTick((n) => n + 1), 1500);
        }
      })();
    });
    // The cleanup has to abort the stream, not just flag cancellation: React
    // ignores a function returned from inside a promise callback, so the watch
    // used to outlive its own effect being torn down and hold `watchRef` set,
    // which made every later attach bail out at the guard above.
    return () => {
      cancelled = true;
      if (retry) window.clearTimeout(retry);
      const active = ctrl;
      ctrl = null;
      if (active && watchRef.current === active) watchRef.current = null;
      replayLeftRef.current = 0;
      active?.abort();
    };
  }, [sessionId, runActive, resuming, projectId, load, watchTick]);


  // Leaving the page cancels any in-flight generation: the server aborts the
  // run, so no zombie stream keeps running in the background and its
  // dead-connection error can't surface as "Failed to fetch" on return.
  useEffect(() => {
    return () => abortRef.current?.abort();
  }, []);

  // resumeTurn finishes the last user turn after a lost connection — silently:
  // its events go nowhere, and the persisted result is reloaded once it
  // finishes, so the user never sees the generation replay. The original run
  // survives client disconnects (server-side), so the retry usually answers
  // "run active" (409) — that means the run is alive and will finish on its
  // own, so we wait and re-check. Only a truly dead run (server restart,
  // crash) gets re-run.
  const resumeTurn = useCallback(
    async (signal: AbortSignal): Promise<boolean> => {
      let waiting = 0;
      let netDown = 0;
      for (;;) {
        if (signal.aborted) return false;
        if (await turnCompleted(projectId, sessionId)) return true;
        try {
          // Empty model: a resume continues the same turn, so it keeps the
          // model that turn was sent with rather than the current selection.
          await retryChat(projectId, sessionId, providerOverride ?? '', '', () => {}, signal);
          return true;
        } catch (e) {
          if (e instanceof DOMException && e.name === 'AbortError') return false;
          const status = (e as { status?: number }).status;
          if (status === 409) {
            // The old run is still going — give it time to finish.
            waiting++;
            if (waiting > 40) return false; // ~3.5 min
            await new Promise((r) => setTimeout(r, 5000));
            continue;
          }
          if (e instanceof TypeError) {
            netDown++;
            if (netDown > 6) return false;
            await new Promise((r) => setTimeout(r, 3000));
            continue;
          }
          return false;
        }
      }
    },
    [projectId, sessionId, providerOverride],
  );

  const run = useCallback(
    async (
      start: (signal: AbortSignal) => Promise<void>,
      // What the caller just put on screen for this turn. If the request dies
      // before the server emits anything, nothing was recorded — the message
      // and its files go back to the composer instead of being erased by the
      // next reload with nothing left to retry from.
      sent?: { key: string; text: string; atts: ComposerAttachment[] },
      replace = false,
    ) => {
      if (streaming && !replace) return;
      const runID = ++runIDRef.current;
      const isCurrent = () => runIDRef.current === runID;
      if (replace) abortRef.current?.abort();
      setStreaming(true);
      turnStartRef.current = Date.now();
      assistantKeyRef.current = null;
      turnAliveRef.current = false;
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      // The request owns this session's stream until it resolves: even after a
      // done event (the composer goes idle), queued follow-up turns keep it
      // streaming. mainStreamRef stays set for the whole request so the status
      // poll never attaches a watch alongside it.
      mainStreamRef.current = true;
      try {
        await start(ctrl.signal);
        if (!isCurrent()) return;
        mainStreamRef.current = false;
        finish();
      } catch (e) {
        if (!isCurrent()) return;
        mainStreamRef.current = false;
        if (e instanceof QueuedError) {
          // The session already had a run, so this message went onto that run's
          // queue instead of opening a stream. Drop the optimistic row: the
          // server persists it when the run drains it and announces it as an
          // injected message, which is where it belongs in the transcript —
          // after the round it was sent during. Keeping the row here is what
          // pinned the message to the bottom, under text that kept streaming,
          // and then showed it twice.
          if (sent) {
            update((prev) =>
              prev.filter((it) => !(it.kind === 'msg' && it.key === sent.key)),
            );
          }
          // This request is over; the run it joined is not.
          setRunActive(true);
          void refreshQueue();
          finish();
          return;
        }
        if (e instanceof BufferedStreamError) {
          // A proxy is holding the response body until the turn is over, so no
          // event will reach this client while it runs. The run itself is fine
          // server-side: fall back to the status poll, which refetches the
          // transcript as rounds commit — the turn then shows its progress in
          // steps instead of freezing behind "Generation still running".
          bufferedRef.current = true;
          setRunActive(true);
          finish();
          return;
        }
        const aborted = e instanceof DOMException && e.name === 'AbortError';
        if (!aborted && e instanceof TypeError && !ctrl.signal.aborted) {
          // The connection died (backgrounded tab, suspended app). Resync the
          // chat from the server instantly; if the turn already completed
          // while we were away, that's all there is to do. Otherwise finish
          // it in the background — streaming the retry live would replay the
          // whole generation in front of the user.
          await load();
          if (!isCurrent()) return;
          // The resync can fail while the network is still down — that is
          // expected, not an error worth showing.
          setLoadError(null);
          if (await turnCompleted(projectId, sessionId)) {
            finish();
            return;
          }
          if (!isCurrent()) return;
          // The run can still be alive server-side — it outlives the connection
          // by design — and then the right move is to attach to its live stream,
          // which replays everything we missed. Resuming instead spins for up to
          // three and a half minutes waiting on a run that is already fine, and
          // leaves "Generation still running…" with nothing streaming it.
          try {
            if ((await api.chatStatus(projectId, sessionId)).running) {
              setRunActive(true);
              finish();
              return;
            }
          } catch {
            // Status unknown — fall through and try to resume.
          }
          setResuming(true);
          assistantKeyRef.current = null;
          toolStackRef.current = {};
          const ok = await resumeTurn(ctrl.signal);
          if (!isCurrent()) return;
          setResuming(false);
          if (ok) {
            await load();
            finish();
            return;
          }
        }
        if (sent && !turnAliveRef.current) {
          // The turn never started: drop the placeholder row and put the text
          // and files back in the composer, so a failed upload — a large file
          // on a flaky connection is the usual way — is recoverable rather
          // than a message that silently disappears.
          update((prev) => prev.filter((it) => it.key !== sent.key));
          setInput((prev) => (prev.trim() ? prev : sent.text));
          if (sent.atts.length > 0) setAttachments((prev) => (prev.length > 0 ? prev : sent.atts));
        }
        update((prev) => [
          ...prev,
          {
            kind: 'msg',
            key: `e${++counterRef.current}`,
            role: 'error',
            content: aborted ? 'Generation stopped.' : streamErrorMsg(e),
          },
        ]);
        finish();
      }
    },
    [streaming, finish, update, resumeTurn, load, sessionId, projectName, notifiedKey],
  );

  const sendText = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      // An attachment on its own is a complete turn — the transcript shows the
      // file with no caption — so only refuse when there is nothing at all.
      if ((!trimmed && attachments.length === 0) || streaming || !llmReady || !modelOverride) return;
      if (uploading) return;
      stickToBottom();
      setInput('');
      setAskPrompt(null); // a new turn supersedes any pending question
      clearErrors(); // the user moved on from the last failure
      // A file that finished uploading travels as an id; one that failed (or
      // was still moving) goes inline, so nothing is ever dropped from a send.
      const chips = attachments;
      const uploadIds = chips.flatMap((a) => (a.uploadId ? [a.uploadId] : []));
      const inline = chips.filter((a) => !a.uploadId).map(toAttachmentInput);
      const atts = inline.length > 0 ? inline : undefined;
      setAttachments([]);
      setAttachError(null);
      const sentKey = `u${++counterRef.current}`;
      update((prev) => [
        ...prev,
        {
          kind: 'msg',
          key: sentKey,
          role: 'user',
          content: trimmed,
          sentAt: Date.now(),
          afterId: newestId(prev),
          attachments: chips.map((a) => ({
            name: a.name,
            mime: a.mime,
            kind: a.kind,
            size: a.content.length,
            // Both kinds open straight away, before the turn is persisted:
            // images inline, text through the file viewer, which fetches the
            // data: URL like any other attachment.
            url:
              a.kind === 'image'
                ? `data:${a.mime};base64,${a.content}`
                : `data:${a.mime || 'text/plain'};charset=utf-8,${encodeURIComponent(a.content)}`,
          })),
        },
      ]);
      void run(
        (signal) =>
          streamChat(
            projectId,
            sessionId,
            trimmed,
            {
              model: modelOverride,
              providerId: providerOverride,
              attachments: atts,
              uploadIds,
              thinking: thinkingEffort || undefined,
            },
            handleEvent,
            signal,
          ),
        { key: sentKey, text: trimmed, atts: chips },
      );
    },
    [streaming, llmReady, projectId, sessionId, modelOverride, providerOverride, handleEvent, run, update, attachments, uploading, thinkingEffort, clearErrors, stickToBottom],
  );

  // Auto-send the New project dialog's "what do you want to create?"
  // description, but only into a chat that is still empty. The dialog's prompt
  // travels in the navigation state, and a browser Back restores that state —
  // so without this guard, returning to a finished chat re-sends the prompt and
  // starts a fresh turn (and its errors) on a conversation that is already done.
  // The history check, not the ref, is what survives the remount: the ref is
  // per-mount, while a reopened chat always has its messages loaded.
  const initialSentRef = useRef(false);
  useEffect(() => {
    if (!initialPrompt || initialSentRef.current) return;
    if (loading || !llmReady || !modelOverride || !sessionId) return;
    initialSentRef.current = true;
    if (loadError || items.length > 0) return;
    sendText(initialPrompt);
  }, [initialPrompt, loading, loadError, items.length, llmReady, modelOverride, sessionId, sendText]);

  // Uploads one chip immediately. A failure leaves the chip in place with its
  // error, and the send falls back to carrying that file inline, so an upload
  // that cannot finish never blocks the message.
  const startUpload = useCallback(
    (chip: ComposerAttachment) => {
      // XHR fires progress many times a second; only a whole percent is worth a
      // re-render.
      let lastPct = -1;
      void uploadAttachment(
        projectId,
        sessionId,
        toAttachmentInput(chip),
        (fraction) => {
          const pct = Math.round(fraction * 100);
          if (pct === lastPct) return;
          lastPct = pct;
          setAttachments((prev) =>
            prev.map((a) => (a.uid === chip.uid ? { ...a, progress: fraction } : a)),
          );
        },
      )
        .then((res) => {
          setAttachments((prev) =>
            prev.map((a) => (a.uid === chip.uid ? { ...a, uploadId: res.id, progress: 1 } : a)),
          );
        })
        .catch((e: unknown) => {
          setAttachments((prev) =>
            prev.map((a) =>
              a.uid === chip.uid
                ? { ...a, uploadError: e instanceof Error ? e.message : 'upload failed' }
                : a,
            ),
          );
        });
    },
    [projectId, sessionId],
  );

  const addFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setAttachError(null);
    let list = Array.from(files);
    if (!supportsImages) {
      const rejected = list.filter((f) => f.type.startsWith('image/'));
      list = list.filter((f) => !f.type.startsWith('image/'));
      if (rejected.length > 0) {
        setAttachError(
          `${rejected[0].name}: this model does not support images — attach text files instead.`,
        );
        if (list.length === 0) return;
      }
    }
    const results = await Promise.all(list.map(readAttachment));
    const room = Math.max(0, MAX_ATTACHMENTS - attachments.length);
    const accepted: ComposerAttachment[] = [];
    let firstError: string | null = null;
    for (const r of results) {
      if ('error' in r) {
        firstError ??= r.error;
        continue;
      }
      if (accepted.length >= room) {
        firstError ??= `Too many attachments (max ${MAX_ATTACHMENTS}).`;
        break;
      }
      accepted.push({ ...r.value, uid: newAttachmentUID(), progress: 0 });
    }
    if (accepted.length > 0) setAttachments((prev) => [...prev, ...accepted]);
    if (firstError) setAttachError(firstError);
    // Start moving the bytes now, not when the message is sent.
    for (const chip of accepted) startUpload(chip);
  };

  const [localStatus, setLocalStatus] = useState<string | null>(null);
  // A status line is a moment, not a record. Without this, an announcement (a
  // compaction, an automatic retry) sat under the composer until the page was
  // reloaded, long after it stopped being true.
  useEffect(() => {
    if (!localStatus) return;
    const t = window.setTimeout(() => setLocalStatus(null), 8000);
    return () => window.clearTimeout(t);
  }, [localStatus]);
  const runLocalCommand = useCallback(async (text: string): Promise<boolean> => {
    const command = text.trim().split(/\s+/)[0];
    const busy = streaming || runActive || resuming;
    if (!CHAT_COMMANDS.some((c) => c.name === command)) return false;
    switch (command) {
      case '/help':
        setLocalStatus(CHAT_COMMANDS.map((c) => `${c.name} ${c.hint.toLowerCase()}`).join(' · '));
        break;
      case '/model':
        setModelPickerOpen(true);
        break;
      case '/tools':
        openTools('mcp');
        break;
      case '/preview':
        restartRef.current?.();
        setLocalStatus('Preview restarting…');
        break;
      case '/stop':
        if (busy) {
          void api.stopChat(projectId, sessionId).catch(() => {});
          abortRef.current?.abort();
          setLocalStatus('Stopped.');
        } else {
          setLocalStatus('Nothing is running.');
        }
        break;
      case '/clear':
        if (busy) {
          setLocalStatus('Stop the current run before clearing.');
          break;
        }
        try {
          await api.truncateMessages(projectId, sessionId, 0);
          // History is gone — nothing left to notify about.
          try { localStorage.removeItem(notifiedKey); } catch {}
          lastNotifiedRef.current = null;
          await load();
          setLocalStatus('Chat cleared.');
        } catch (e) {
          setLocalStatus(errMsg(e));
        }
        break;
      case '/compact':
        if (busy) {
          setLocalStatus('Stop the current run before compacting.');
          break;
        }
        setLocalStatus('Compacting conversation…');
        try {
          await api.compact(projectId, sessionId);
          loadContext();
          setLocalStatus('Conversation compacted.');
        } catch (e) {
          setLocalStatus(errMsg(e));
        }
        break;
      case '/fork':
        if (streaming) {
          setLocalStatus('Stop the current run before forking.');
          break;
        }
        try {
          // The server copies the transcript and (on the harness path) forks the
          // durable conversation too, so the new thread starts from the same
          // history without sharing the original's future.
          const res = await api.forkSession(projectId, sessionId, text.trim().slice('/fork'.length).trim() || undefined);
          setSessions((prev) => [...prev, res.session]);
          setSessionId(res.session.id);
          rememberSession(res.session.id);
          setLocalStatus(`Forked into ${res.session.name}.`);
        } catch (e) {
          setLocalStatus(errMsg(e));
        }
        break;
      case '/plan':
        // Not a local command — the message goes to the agent as-is.
        return false;
    }
    setInput('');
    return true;
  }, [projectId, sessionId, streaming, runActive, resuming, load, loadContext, rememberSession]);

  // Sends a mid-run message. `steer` hands it to the running turn, which is the
  // send button's default; without it the message waits its turn in the queue.
  // Either way it renders from the server's queue state, so the two paths differ
  // only in when the agent sees it.
  const enqueue = useCallback(
    async (text: string, steer: boolean, chips: ComposerAttachment[] = []) => {
      const uploadIds = chips.flatMap((a) => (a.uploadId ? [a.uploadId] : []));
      const inline = chips.filter((a) => !a.uploadId).map(toAttachmentInput);
      const atts = inline.length > 0 ? inline : [];
      const res = await api.queueChat(
        projectId,
        sessionId,
        text,
        modelOverride,
        providerOverride,
        undefined,
        atts,
        uploadIds,
      );
      if (res.stream) {
        // The previous run ended before this request arrived, so this exact
        // response is the new turn. Reuse it: parsing it as JSON lost the live
        // stream, and posting again would run the prompt twice.
        const stream = res.stream;
        await load({ quiet: true });
        const sentKey = `u${++counterRef.current}`;
        update((prev) => [
          ...prev,
          {
            kind: 'msg',
            key: sentKey,
            role: 'user',
            content: text,
            sentAt: Date.now(),
            afterId: newestId(prev),
            attachments: chips.map((a) => ({
              name: a.name,
              mime: a.mime,
              kind: a.kind,
              size: a.content.length,
              url:
                a.kind === 'image'
                  ? `data:${a.mime};base64,${a.content}`
                  : `data:${a.mime || 'text/plain'};charset=utf-8,${encodeURIComponent(a.content)}`,
            })),
          },
        ]);
        await run(async (signal) => {
          await streamChatResponse(stream, handleEvent, signal);
        }, { key: sentKey, text, atts: chips }, true);
        return;
      }
      if (!res.queued) {
        // The run finished before this arrived, so it became a normal turn.
        void refreshQueue();
        return;
      }
      if (steer && res.id) {
        // Promote it onto the steer stream. A failure leaves it queued, which is
        // the right fallback: it still gets sent, just as the next turn.
        await api.chatQueueSteer(projectId, sessionId, res.id).catch(() => {});
        void refreshQueue();
        return;
      }
      // Optimistic row; the next refreshQueue() replaces it with the server's
      // own metadata (which is what the chips read).
      const metas: ChatAttachmentMeta[] | undefined =
        chips.length > 0
          ? chips.map((a) => ({
              name: a.name,
              mime: a.mime,
              kind: a.kind,
              size: a.content.length,
            }))
          : undefined;
      setQueued((prev) => [...prev, { id: res.id ?? '', text, attachments: metas }]);
    },
    [projectId, sessionId, modelOverride, providerOverride, refreshQueue, run, handleEvent, load],
  );

  const send = useCallback(async () => {
    if (uploading) return;
    if (await runLocalCommand(input)) return;
    // Anything that really sends marks the session used, so leaving it later
    // does not delete it as an unused one.
    markSessionUsed(sessionId);
    if (streaming || runActive) {
      // Mid-run sends carry their attachments too: the queued message keeps
      // them, and whichever turn drains it delivers the files with the text.
      const text = input.trim();
      if (!text && attachments.length === 0) return;
      const atts = attachments;
      stickToBottom();
      clearErrors();
      setInput('');
      setAttachments([]);
      setSuggestions([]);
      try {
        await enqueue(text, true, atts);
        setExpanded(false);
      } catch (e) {
        setInput(text);
        setAttachments(atts);
        setLoadError(errMsg(e));
      }
      return;
    }
    sendText(input);
    setExpanded(false);
  }, [input, streaming, runActive, attachments, uploading, runLocalCommand, sendText, enqueue, clearErrors, stickToBottom]);

  // The secondary action beside Send: queue without steering, so the message
  // waits for the next turn instead of joining the running one.
  const queueInput = useCallback(async () => {
    const text = input.trim();
    if ((!text && attachments.length === 0) || !(streaming || runActive) || uploading) return;
    const atts = attachments;
    clearErrors();
    setInput('');
    setAttachments([]);
    setSuggestions([]);
    try {
      await enqueue(text, false, atts);
      setExpanded(false);
    } catch (e) {
      setInput(text);
      setAttachments(atts);
      setLoadError(errMsg(e));
    }
  }, [input, streaming, runActive, attachments, uploading, enqueue, clearErrors]);

  // Moves a queued message up/down (optimistically; the server is the source
  // of truth on the next refresh).
  const moveQueued = useCallback(
    async (idx: number, dir: -1 | 1) => {
      setQueued((prev) => {
        const j = idx + dir;
        if (j < 0 || j >= prev.length) return prev;
        const next = [...prev];
        [next[idx], next[j]] = [next[j], next[idx]];
        void api
          .chatQueueReorder(projectId, sessionId, next.map((m) => m.id))
          .catch(() => void refreshQueue());
        return next;
      });
    },
    [projectId, sessionId, refreshQueue],
  );

  // Serialize hold changes ahead of edits. Otherwise a delayed hold(true) can
  // land after the edit's atomic save+release and strand the row forever.
  const queueHold = useCallback(
    (id: string, held: boolean): Promise<void> => {
      const next = queueHoldRef.current
        .catch(() => {})
        .then(() => api.chatQueueHold(projectId, sessionId, id, held));
      queueHoldRef.current = next;
      return next;
    },
    [projectId, sessionId],
  );

  // Replaces one queued message's text in place. The server save releases the
  // hold atomically; keep the editor open (and held) if that save fails.
  const editQueued = useCallback(
    async (id: string, text: string) => {
      const trimmed = text.trim();
      if (!trimmed) {
        setLocalStatus('A queued message cannot be empty.');
        return;
      }
      // Enter is immediately followed by blur as the editor closes. Only one
      // of those events may issue the edit.
      if (queueEditSavingRef.current === id) return;
      queueEditSavingRef.current = id;
      setQueued((prev) => prev.map((m) => (m.id === id ? { ...m, text: trimmed } : m)));
      try {
        await queueHoldRef.current.catch(() => {});
        await api.chatQueueEdit(projectId, sessionId, id, trimmed);
        if (queueEditIdRef.current === id) {
          queueEditIdRef.current = null;
          setQueueEditId(null);
          setQueueEditText('');
        }
        void refreshQueue();
      } catch (e) {
        setLocalStatus(errMsg(e));
        void refreshQueue();
      } finally {
        queueEditSavingRef.current = null;
      }
    },
    [projectId, sessionId, refreshQueue],
  );

  // Mark a queued message held (being edited) so the server's follow-up
  // drain skips it, and release the hold when the edit ends.
  const setQueueEditing = useCallback(
    (id: string | null, text: string) => {
      const previous = queueEditIdRef.current;
      queueEditIdRef.current = id;
      setQueueEditId(id);
      setQueueEditText(text);
      if (previous && previous !== id) {
        void queueHold(previous, false).catch(() => {});
      }
      if (id) {
        void queueHold(id, true).catch(() => {});
      }
    },
    [queueHold],
  );

  // Leaving the page abandons any in-progress edit — release the hold so the
  // message isn't stuck.
  useEffect(() => {
    return () => {
      if (queueEditIdRef.current) {
        void queueHold(queueEditIdRef.current, false).catch(() => {});
      }
    };
  }, [queueHold]);

  // Exports a diagnostics dump of this chat (version, provider, run state,
  // session messages) as a JSON file — for reporting chats that end oddly.
  const exportDiagnostics = useCallback(async () => {
    if (!sessionId) return;
    try {
      const dump = await api.chatDiagnostics(projectId, sessionId);
      const blob = new Blob([JSON.stringify(dump, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `v1-diagnostics-${projectId}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setLocalStatus('Diagnostics downloaded.');
    } catch (e) {
      setLocalStatus(errMsg(e));
    }
  }, [projectId, sessionId]);

  // Steers one queued message into the current run: the agent picks it up at
  // the next round boundary instead of waiting for the queue. The message
  // shows as "steering" until it lands as an injected message.
  const steerQueued = useCallback(
    async (id: string) => {
      const entry = queued.find((m) => m.id === id);
      try {
        await api.chatQueueSteer(projectId, sessionId, id);
        setQueued((prev) => prev.filter((m) => m.id !== id));
        if (entry) {
          setSteering((prev) => [
            ...prev,
            { id: entry.id, text: entry.text, attachments: entry.attachments },
          ]);
        }
      } catch {
        void refreshQueue();
      }
    },
    [projectId, sessionId, queued, refreshQueue],
  );

  // Deletes a queued follow-up so it is never sent.
  const deleteQueued = useCallback(
    async (id: string) => {
      setQueued((prev) => prev.filter((m) => m.id !== id));
      try {
        await api.chatQueueDelete(projectId, sessionId, id);
      } catch {
        void refreshQueue();
      }
    },
    [projectId, sessionId, refreshQueue],
  );

  const updateSuggestions = useCallback((value: string) => {
    const cursor = taRef.current?.selectionStart ?? value.length;
    const before = value.slice(0, cursor);
    const tokenMatch = before.match(/(?:^|\s)([@#/][^\s]*)$/);
    if (!tokenMatch) { setSuggestions([]); return; }
    const token = tokenMatch[1];
    const query = token.slice(1).toLowerCase();
    setSuggestionIndex(0);
    if (token[0] === '/') {
      setSuggestions(
        CHAT_COMMANDS.filter((c) => c.name.slice(1).startsWith(query)).map((c) => ({
          // /plan takes a prompt after it — insert the trailing space so the
          // user can type straight away.
          insert: c.name === '/plan' ? '/plan ' : c.name,
          label: c.name,
          hint: c.hint,
        })),
      );
      return;
    }
    if (token[0] === '@') {
      setSuggestions(
        fileList
          .filter((p) => p.toLowerCase().includes(query))
          .slice(0, 8)
          .map((p) => ({ insert: `@${p}`, label: p })),
      );
      return;
    }
    setSuggestions(
      skillList
        .filter((x) => x.name.toLowerCase().includes(query))
        .slice(0, 8)
        .map((x) => ({ insert: `#${x.name}`, label: `#${x.name}`, hint: x.hint })),
    );
  }, [fileList, skillList]);

  // Pick the highlighted suggestion: slash commands run right away (they take
  // no arguments), @/# tokens complete in the textarea.
  const chooseSuggestion = useCallback((suggestion: string) => {
    const textarea = taRef.current;
    const cursor = textarea?.selectionStart ?? input.length;
    const before = input.slice(0, cursor);
    const match = before.match(/(?:^|\s)([@#/][^\s]*)$/);
    if (!match) return;
    const start = cursor - match[1].length;
    const next = input.slice(0, start) + suggestion + ' ' + input.slice(cursor);
    setInput(next);
    setSuggestions([]);
    requestAnimationFrame(() => {
      textarea?.focus();
      const nextCursor = start + suggestion.length + 1;
      textarea?.setSelectionRange(nextCursor, nextCursor);
    });
  }, [input]);

  // Pick the highlighted suggestion: slash commands run right away (they take
  // no arguments), @/# tokens complete in the textarea.
  const acceptSuggestion = useCallback(
    (s: Suggestion) => {
      if (s.insert.startsWith('/')) {
        setSuggestions([]);
        void runLocalCommand(s.insert);
      } else {
        chooseSuggestion(s.insert);
      }
    },
    [runLocalCommand, chooseSuggestion],
  );

  const regenerate = useCallback(() => {
    if (streaming || runActive || resuming || !llmReady) return;
    update((prev) => {
      let idx = -1;
      for (let i = prev.length - 1; i >= 0; i--) {
        const it = prev[i];
        if (it.kind === 'msg' && it.role === 'assistant') {
          idx = i;
          break;
        }
      }
      if (idx === -1) return prev;
      return prev.map((it, i) => (i === idx ? { ...it, stale: true } : it));
    });
    setAskPrompt(null); // re-running the turn supersedes any pending question
    void run(async (signal) => {
      await retryChat(projectId, sessionId, providerOverride ?? '', modelOverride ?? '', handleEvent, signal);
      // A continued retry folds the partial + continuation into one message
      // and drops the error — reload to show that merged state.
      await load();
    });
  }, [streaming, runActive, resuming, llmReady, projectId, sessionId, handleEvent, run, update, load, providerOverride, modelOverride]);

  const setItemEditing = useCallback(
    (key: string, editing: boolean) => {
      update((prev) =>
        prev.map((it) => (it.kind === 'msg' && it.key === key ? { ...it, editing } : it)),
      );
    },
    [update],
  );

  // Editing a persisted user message rewinds the thread to it (drops the
  // display tail) and re-runs from the edited text via editMessageId.
  const editUserMessage = useCallback(
    (key: string, text: string) => {
      const trimmed = text.trim();
      const id = Number(key);
      if (!trimmed || streaming || runActive || resuming || !llmReady || !persisted(key)) return;
      setItemEditing(key, false);
      update((prev) => {
        const idx = prev.findIndex((it) => it.kind === 'msg' && it.key === key);
        if (idx === -1) return prev;
        const edited: MsgItem = {
          ...(prev[idx] as MsgItem),
          kind: 'msg',
          role: 'user',
          content: trimmed,
          editing: false,
          stale: false,
          toolCalls: undefined,
          toolResults: undefined,
        };
        return prev.slice(0, idx).concat(edited);
      });
      toolStackRef.current = {};
      assistantKeyRef.current = null;
      void run((signal) =>
        streamChat(
          projectId,
          sessionId,
          trimmed,
          {
            model: modelOverride,
            providerId: providerOverride,
            editMessageId: id,
            thinking: thinkingEffort || undefined,
          },
          handleEvent,
          signal,
        ),
      );
    },
    [streaming, runActive, resuming, llmReady, projectId, sessionId, modelOverride, providerOverride, handleEvent, run, update, thinkingEffort],
  );

  // Rewind/revert: cut the thread back to a chosen message (drops everything
  // after it) without re-running.
  const rewindTo = useCallback(
    async (key: string) => {
      const id = Number(key);
      if (!persisted(key) || streaming || runActive || resuming) return;
      try {
        await api.truncateMessages(projectId, sessionId, id);
        await load();
      } catch (e) {
        setLoadError(errMsg(e));
      }
    },
    [projectId, sessionId, streaming, runActive, resuming, load],
  );

  // Rewinds immediately, or opens the approval dialog when the setting
  // requires one.
  const [rewindTarget, setRewindTarget] = useState<{ key: string; text: string } | null>(null);
  const requestRewind = useCallback(
    (key: string, text: string) => {
      if (rewindApproval) {
        setRewindTarget({ key, text });
      } else {
        void rewindTo(key);
      }
    },
    [rewindApproval, rewindTo],
  );

  // Stopping throws away work in progress, so it asks first. The button sits
  // next to Send, where a mis-tap is easy.
  const [confirmStopOpen, setConfirmStopOpen] = useState(false);

  const stop = () => {
    // Runs survive the stream abort (they are detached server-side) — tell
    // the server to cancel explicitly, then drop the connection.
    void api.stopChat(projectId, sessionId).catch(() => {});
    abortRef.current?.abort();
  };

  const compactNow = async () => {
    setCtxCompacting(true);
    try {
      await api.compact(projectId, sessionId);
      loadContext();
      setCtxOpen(false);
    } catch (e) {
      setLocalStatus(errMsg(e));
    } finally {
      setCtxCompacting(false);
    }
  };

  const respondPerm = useCallback(
    async (allow: boolean) => {
      const p = permPrompt;
      if (!p) return;
      try {
        await api.permissionRespond(projectId, p.requestId, allow);
      } catch {
        // 404 — already answered; treat as resolved
      }
      setPermPrompt(null);
    },
    [permPrompt, projectId],
  );

  const answerAsk = useCallback(
    async (result: AskResultView) => {
      const a = askPrompt;
      const clean = result.answers.filter((x) => x.answer.trim() !== '');
      const globalNote = result.globalNote?.trim() || undefined;
      if (!a || clean.length === 0) return;
      // Show the answers in the transcript block right away — the persisted
      // tool result catches up on the next load.
      update((prev) => {
        // Update the most recent open ask — live item or the last message
        // carrying an ask_user call.
        for (let i = prev.length - 1; i >= 0; i--) {
          const it = prev[i];
          if (it.kind === 'ask') {
            const next = [...prev];
            next[i] = { ...it, result: { answers: clean, globalNote } };
            return next;
          }
          if (
            it.kind === 'msg' &&
            it.role === 'assistant' &&
            it.toolCalls?.some((c) => c.name === 'ask_user')
          ) {
            const next = [...prev];
            next[i] = {
              ...it,
              toolResults: [
                ...(it.toolResults ?? []),
                { name: 'ask_user', detail: JSON.stringify({ answers: clean, globalNote }) },
              ],
            };
            return next;
          }
        }
        return prev;
      });
      setAskPrompt(null);
      try {
        await api.askRespond(projectId, sessionId, a.requestId, clean, globalNote);
      } catch {
        // 404 — already answered or timed out
      }
    },
    [askPrompt, projectId, sessionId, update],
  );

  // Keys of the user's messages, in order — the minimap shows one dot each.

  // Stable identity: an inline arrow here would make every row re-render on
  // each transcript update (memo compares props by reference), which is what
  // made typing stutter while tokens streamed.
  const onAskAnswered = useCallback(
    (answer: AskResultView) => {
      void answerAsk(answer);
    },
    [answerAsk],
  );
  const userKeys = useMemo(
    () =>
      items.filter((it) => it.kind === 'msg' && it.role === 'user').map((it) => it.key),
    [items],
  );

  // Keys of the assistant messages that closed their turn — the usage line
  // (per-turn token counts) only shows on these. Tool-carrying rounds are never
  // turn-final: a message with tool calls always continues the turn, and the
  // usage-only markers on older history must not split collapsed-tool groups.
  const turnEndKeys = useMemo(() => {
    const keys = new Set<string>();
    let pending = true;
    let lastMsg = true; // the newest message in the list
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.kind !== 'msg') continue;
      if (it.role === 'user') {
        pending = true;
      } else if (it.role === 'assistant') {
        // While a run is active, the newest message is mid-turn (its text
        // isn't persisted until the round ends, so the last row looks final
        // on a return/reload) — its totals must not print yet.
        const toolRound = (it.toolCalls?.length ?? 0) > 0;
        if (pending && !toolRound && !(lastMsg && (streaming || runActive))) keys.add(it.key);
        pending = false;
      }
      lastMsg = false;
    }
    return keys;
  }, [items, streaming, runActive]);

  // Composer pieces, shared between the normal row layout and the expanded
  // layout (top button row in the corners, text field below at full width).
  //
  // Holding + opens the same menu as tapping it, with the debug-only actions in
  // it: dumping a chat for a bug report should not require turning the Debug HUD
  // on first. The tap that follows a hold is swallowed, or the menu it just
  // opened would close again on release.
  const plusHold = useRef<number | null>(null);
  const plusHeld = useRef(false);
  const [plusDebug, setPlusDebug] = useState(false);
  const cancelPlusHold = () => {
    if (plusHold.current !== null) {
      window.clearTimeout(plusHold.current);
      plusHold.current = null;
    }
  };
  const startPlusHold = () => {
    plusHeld.current = false;
    cancelPlusHold();
    // Short enough to feel like a hold rather than a wait; the tap that follows
    // is still swallowed, so the menu does not open and close in one press.
    plusHold.current = window.setTimeout(() => {
      plusHold.current = null;
      plusHeld.current = true;
      setTodosOpen(false);
      setThinkingOpen(false);
      setPlusDebug(true);
      setPlusOpen(true);
    }, 250);
  };
  const plusButton = (
    <IconButton
      onClick={() => {
        if (plusHeld.current) {
          plusHeld.current = false;
          return;
        }
        // Reopening the + menu dismisses any sub-menu first.
        setTodosOpen(false);
        setThinkingOpen(false);
        if (plusOpen) {
          setPlusOpen(false);
          setPlusDebug(false);
        } else {
          setPlusOpen(true);
        }
      }}
      onPointerDown={startPlusHold}
      onPointerUp={cancelPlusHold}
      onPointerLeave={cancelPlusHold}
      onPointerCancel={cancelPlusHold}
      onContextMenu={(e) => e.preventDefault()}
      aria-label="More actions"
      title="More actions"
      // Holding a button on touch (or with the mouse) otherwise starts text
      // selection / the iOS callout under the finger instead of the hold.
      className={`relative z-30 h-8! w-8! shrink-0 touch-none select-none [-webkit-touch-callout:none] md:h-9! md:w-9! ${
        plusOpen ? 'bg-border text-text' : ''
      }`}
    >
      <IconPlus className="h-4 w-4" />
    </IconButton>
  );
  const collapseButton = (
    <IconButton
      onClick={() => setExpanded(false)}
      aria-label="Collapse composer"
      title="Collapse composer"
      className="h-8! w-8! shrink-0 md:h-9! md:w-9!"
    >
      <IconCompress className="h-4 w-4" />
    </IconButton>
  );
  const toolsButton = (
    <IconButton
      onClick={() => openTools('mcp')}
      aria-label="Tools, skills & permissions"
      title="Tools, skills & permissions"
      className="h-8! w-8! shrink-0 md:h-9! md:w-9!"
    >
      <IconWrench className="h-4 w-4" />
    </IconButton>
  );
  const attachButton = (
    <IconButton
      onClick={() => fileRef.current?.click()}
      disabled={!hasModel}
      aria-label="Attach a file"
      title={
        !hasModel
          ? 'Select a model first'
          : supportsImages
            ? 'Attach a file (image or text)'
            : 'Attach a text file (this model does not support images)'
      }
      className="h-8! w-8! shrink-0 md:h-9! md:w-9!"
    >
      <IconPaperclip className="h-4 w-4" />
    </IconButton>
  );
  const todosDone = todos.filter((t) => t.done).length;
  // The first unfinished item is what the agent is working on right now, so it is
  // the one worth calling out; everything after it is still only planned.
  // An explicit in_progress wins; otherwise the first unfinished item is the one
  // being worked on, which is what a live list means.
  const markedActive = todos.findIndex((t) => t.status === 'in_progress');
  const todosActive = markedActive >= 0 ? markedActive : todos.findIndex((t) => !t.done);
  const tasksButton = todos.length > 0 && (
    <IconButton
      onClick={() => {
        setPlusOpen(false);
        setThinkingOpen(false);
        setTodosOpen((o) => !o);
      }}
      aria-label="Todos"
      title={`Todos (${todos.filter((t) => !t.done).length} left)`}
      className={`relative z-30 h-8! w-8! shrink-0 md:h-9! md:w-9! ${
        todosOpen ? 'bg-border text-text' : ''
      }`}
    >
      <IconCheck className="h-4 w-4" />
    </IconButton>
  );
  const stopButton = (streaming || runActive || resuming) && (
    <IconButton
      onClick={() => setConfirmStopOpen(true)}
      aria-label="Stop generating"
      title="Stop generating"
      className="h-8! w-8! shrink-0 bg-red-500 text-white hover:opacity-90 hover:text-white md:h-9! md:w-9!"
    >
      <IconSquare className="h-4 w-4" />
    </IconButton>
  );
  // Compact thinking toggle for the expanded composer row (the header shows
  // the level as text instead). Mirrors the todos button: toggles, sits above
  // the popup backdrop, and lights up while its popup is open.
  const thinkingIconButton = showThinking && (
    <IconButton
      disabled={thinkingLoading}
      onClick={() => {
        setPlusOpen(false);
        setTodosOpen(false);
        setThinkingOpen((o) => !o);
      }}
      aria-label="Thinking level"
      title={`Thinking: ${thinkingLoading ? '…' : thinkingLabel || 'off'} — click to change`}
      className={`relative z-30 h-8! w-8! shrink-0 md:h-9! md:w-9! ${
        thinkingOpen ? 'bg-border' : ''
      } ${thinkingColor.text}`}
    >
      <IconBrain className={`h-4 w-4 ${thinkingLoading ? 'animate-spin' : ''}`} />
    </IconButton>
  );
  // Only while a run is active and there is something to send. Send steers, so
  // this is the alternative for a message that should wait for the next turn.
  const queueButton = (streaming || runActive) && (input.trim() !== '' || attachments.length > 0) && (
    <IconButton
      onClick={() => void queueInput()}
      disabled={!hasModel}
      aria-label="Queue for the next turn"
      title="Queue — waits for the next turn instead of steering this run"
      className="h-8! w-8! shrink-0 bg-primary text-primary-text hover:opacity-90 hover:text-primary-text disabled:bg-border disabled:text-faint md:h-9! md:w-9!"
    >
      <IconList className="h-4 w-4" />
    </IconButton>
  );
  const sendButton = (
    <IconButton
      onClick={() => void send()}
      disabled={(!input.trim() && attachments.length === 0) || !hasModel || uploading}
      aria-label={streaming || runActive ? 'Steer the running turn' : 'Send message'}
      title={
        uploading
          ? 'Still uploading the attached file…'
          : streaming || runActive
            ? 'Send to steer the current run — it becomes a follow-up turn if the run finishes first'
            : hasModel
              ? 'Send message'
              : 'Select a model first'
      }
      className="h-8! w-8! shrink-0 bg-primary text-primary-text hover:opacity-90 hover:text-primary-text disabled:bg-border disabled:text-faint md:h-9! md:w-9!"
    >
      <IconArrowUp className="h-4 w-4" />
    </IconButton>
  );

  const textField = (
    <div className={`relative min-w-0 flex-1 ${expanded ? 'h-full min-h-0 w-full' : ''}`}>
      {/* The textarea's own text is transparent; this echo beneath it
          renders the same text with @/# tags pilled. The echo must
          keep the textarea's exact font/padding metrics — the pill
          uses negative margins to cancel its padding, otherwise the
          caret and selection drift from the visible text. */}
      <div
        ref={echoRef}
        aria-hidden
        className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words px-1.5 py-1 text-base sm:text-sm md:py-1.5"
      >
        <TaggedText
          text={input}
          pillClassName="-mx-0.5 rounded-sm bg-border px-0.5 text-accent"
          valid={validTag}
        />
        {'​'}
      </div>
      <textarea
        ref={taRef}
        rows={1}
        value={input}
        autoCorrect="off"
        placeholder="Describe what to build…"
        onChange={(e) => {
          setInput(e.target.value);
          void updateSuggestions(e.target.value);
        }}
        onPaste={(e) => {
          const cd = e.clipboardData;
          if (!cd) return;
          // Files on the clipboard (a screenshot, a copied file) attach to the
          // message instead of pasting their name as text.
          if (cd.files && cd.files.length > 0) {
            e.preventDefault();
            void addFiles(cd.files);
            return;
          }
          const text = cd.getData('text/plain');
          // Large pastes become a text attachment instead of flooding the
          // composer — the sent message references it as a highlighted chip.
          if (!text || (text.length <= 1200 && text.split('\n').length <= 40)) {
            // Small pastes are inserted here rather than by the browser: rich
            // sources (spreadsheets, terminals, editors) put block whitespace at
            // the edges of the copied fragment, and the native paste drops it
            // verbatim — which showed up as a stray space or blank line between
            // the cursor and the pasted text.
            if (!text) return;
            e.preventDefault();
            const ta = taRef.current;
            if (!ta) return;
            const clean = text.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
            if (!clean) return;
            const start = ta.selectionStart;
            const end = ta.selectionEnd;
            const next = ta.value.slice(0, start) + clean + ta.value.slice(end);
            setInput(next);
            const pos = start + clean.length;
            requestAnimationFrame(() => {
              ta.selectionStart = pos;
              ta.selectionEnd = pos;
              ta.scrollTop = ta.scrollHeight;
              syncComposer();
            });
            void updateSuggestions(next);
            return;
          }
          e.preventDefault();
          if (attachments.length >= MAX_ATTACHMENTS) {
            setAttachError(`Too many attachments (max ${MAX_ATTACHMENTS}).`);
            return;
          }
          const name = `paste-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
          const chip: ComposerAttachment = {
            name,
            mime: 'text/plain',
            kind: 'text',
            content: text,
            uid: newAttachmentUID(),
            progress: 0,
          };
          setAttachments((prev) => (prev.length >= MAX_ATTACHMENTS ? prev : [...prev, chip]));
          // A large paste is a file like any other: upload it now, so sending
          // does not carry it.
          startUpload(chip);
        }}
        onKeyDown={(e) => {
          if (suggestions.length > 0 && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            setSuggestionIndex((i) => (e.key === 'ArrowDown'
              ? (i + 1) % suggestions.length
              : (i + suggestions.length - 1) % suggestions.length));
            return;
          }
          if (suggestions.length > 0 && e.key === 'Tab') {
            e.preventDefault();
            chooseSuggestion(suggestions[suggestionIndex].insert);
            return;
          }
          if (suggestions.length > 0 && e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            acceptSuggestion(suggestions[suggestionIndex]);
            return;
          }
          if (e.key === 'Escape' && suggestions.length > 0) {
            e.preventDefault();
            setSuggestions([]);
            return;
          }
          // Double-space immediately after a list marker indents the item one
          // level. Only there: at keydown the first space is already in the
          // value, so the line must be exactly the marker plus that space. A
          // double space anywhere else on the line is left to the keyboard, which
          // is what lets iOS turn it into ". " — swallowing it anywhere on a list
          // line broke that.
          if (e.key === ' ' && taRef.current && suggestions.length === 0) {
            const ta = taRef.current;
            if (ta.selectionStart === ta.selectionEnd && ta.selectionStart > 0) {
              const before = input.slice(0, ta.selectionStart);
              const lineStart = before.lastIndexOf('\n') + 1;
              const line = before.slice(lineStart);
              if (/^[ \t]*([-*+]|\d+[.)]) $/.test(line)) {
                e.preventDefault();
                const next = input.slice(0, lineStart) + '  ' + input.slice(lineStart);
                setInput(next);
                const pos = ta.selectionStart + 2;
                requestAnimationFrame(() => {
                  ta.selectionStart = pos;
                  ta.selectionEnd = pos;
                });
                void updateSuggestions(next);
                return;
              }
            }
          }
          // Backspace on an empty, indented list item (depth 2+) un-indents it
          // one level instead of deleting the space after the marker.
          if (e.key === 'Backspace' && taRef.current && suggestions.length === 0) {
            const ta = taRef.current;
            if (ta.selectionStart === ta.selectionEnd) {
              const selStart = ta.selectionStart;
              const before = input.slice(0, selStart);
              const lineStart = before.lastIndexOf('\n') + 1;
              const nl = input.indexOf('\n', lineStart);
              const lineEnd = nl === -1 ? input.length : nl;
              const line = input.slice(lineStart, lineEnd);
              if (selStart === lineEnd && /^[ \t]{2,}([-*+]|\d+[.)])[ \t]+$/.test(line)) {
                e.preventDefault();
                const next = input.slice(0, lineStart) + line.slice(2) + input.slice(lineEnd);
                setInput(next);
                const pos = selStart - 2;
                requestAnimationFrame(() => {
                  ta.selectionStart = pos;
                  ta.selectionEnd = pos;
                  syncComposer();
                });
                void updateSuggestions(next);
                return;
              }
            }
          }
          // On desktop the send shortcut is Cmd/Ctrl+Enter, so a plain Enter is
          // a newline there too — the composer is a markdown editor, and
          // Enter-to-send made a multi-line paragraph impossible to write.
          const sendCombo = isDesktop && (e.metaKey || e.ctrlKey);
          // Markdown list continuation: starting a new line inside a list
          // item autofills the bullet/number marker (keeping the indent);
          // an empty item ends the list instead.
          if (e.key === 'Enter' && !sendCombo) {
            const ta = taRef.current;
            if (ta && suggestions.length === 0) {
              const selStart = ta.selectionStart;
              const before = input.slice(0, selStart);
              const lineStart = before.lastIndexOf('\n') + 1;
              const line = before.slice(lineStart);
              const m = line.match(/^([ \t]*)([-*+]|\d+[.)])\s+(.*)$/);
              if (m && m[2].trim() !== '') {
                // Insert the real newline plus the continued marker — the
                // default Enter handling is suppressed, so the line break
                // must be added here or the marker lands glued to the text.
                const marker = m[1] + m[2] + ' ';
                const pos = selStart + 1 + marker.length;
                e.preventDefault();
                setInput(input.slice(0, selStart) + '\n' + marker + input.slice(ta.selectionEnd));
                requestAnimationFrame(() => {
                  ta.selectionStart = pos;
                  ta.selectionEnd = pos;
                  // The caret is on the new last line, but the box has not grown
                  // yet at this point, so pin it here as well: the auto-grow
                  // effect runs later and only sees a selection it can no longer
                  // tell apart from the previous one, which left the caret's row
                  // below the fold until the next keystroke.
                  ta.scrollTop = ta.scrollHeight;
                  syncComposer();
                });
                return;
              }
            }
          }
          if (e.key === 'Enter' && sendCombo) {
            e.preventDefault();
            void send();
          }
        }}
        onScroll={(e) => {
          const echo = echoRef.current;
          if (echo) echo.scrollTop = e.currentTarget.scrollTop;
        }}
        className={`relative block min-h-[32px] w-full resize-none bg-transparent px-1.5 py-1 text-base text-transparent caret-accent outline-none placeholder:text-faint sm:text-sm md:min-h-[36px] md:py-1.5 ${
          expanded ? 'h-full max-h-none' : 'max-h-40'
        }`}
      />
    </div>
  );

  // Ring/border hue for the context button — matches the ring's current
  // fill color so the button border and the ring always agree.
  const ctxPct = ctx && !ctxLoading ? Math.min(100, (ctx.used / ctx.budget) * 100) : 0;
  const ctxHue = 120 - (120 * ctxPct) / 100;
  const ctxBorder = `hsl(${ctxHue} 70% 50% / 0.45)`;

  // Plan usage: the provider's own allowance buckets. A provider that publishes
  // none answers supported:false, which disables the button instead of hiding
  // it, so the row keeps its shape and the tooltip says why.
  const usageWindows: ProviderUsageWindow[] = usage?.windows ?? [];
  const usageWorst = worstWindow(usageWindows);
  const usageSupported = usage?.supported !== false;
  const usageBorder =
    usageSupported && usageWorst
      ? `hsl(${120 - (120 * Math.min(100, usageWorst.percent)) / 100} 70% 50% / 0.45)`
      : undefined;

  // Each square composer button, keyed so the saved order/hidden layout can pick
  // from them. `null` means "not applicable right now" (a provider with no
  // thinking levels, a phone without the tool/task panes) and the row drops it.
  const composerButtons: Record<ComposerButton, ReactNode> = {
    thinking: !showThinking ? null : (
      <button
        type="button"
        disabled={thinkingLoading}
        onClick={() => {
          setPlusOpen(false);
          setTodosOpen(false);
          setCtxOpen(false);
          setUsageOpen(false);
          setThinkingOpen(true);
        }}
        aria-label="Thinking level"
        title={`Thinking: ${thinkingLoading ? '…' : thinkingLabel || 'off'} — click to change`}
        className={`flex min-h-[36px] shrink-0 items-center rounded-md border px-2.5 py-1 transition-colors hover:text-text disabled:cursor-not-allowed disabled:opacity-60 ${thinkingColor.border} ${thinkingColor.text}`}
      >
        <IconBrain className={`h-3.5 w-3.5 shrink-0 ${thinkingLoading ? 'animate-spin' : ''}`} />
      </button>
    ),
    context: (
      <button
        type="button"
        onClick={() => {
          setPlusOpen(false);
          setTodosOpen(false);
          setThinkingOpen(false);
          setUsageOpen(false);
          setCtxOpen((o) => !o);
        }}
        aria-label="Context usage"
        title="Context usage — click for details and compaction"
        className={`flex min-h-[36px] shrink-0 items-center rounded-md border px-2.5 py-1 transition-colors hover:text-text ${
          ctxOpen ? 'bg-border' : ''
        }`}
        style={{ borderColor: ctxBorder }}
      >
        {/* While loading the ring shows 0%; the sweep animation plays
            when the real value lands. */}
        <ContextRing ctx={ctxLoading || !ctx ? null : ctx} />
      </button>
    ),
    usage: (
      <button
        type="button"
        disabled={!usageSupported}
        onClick={() => {
          setPlusOpen(false);
          setTodosOpen(false);
          setThinkingOpen(false);
          setCtxOpen(false);
          // Opening is when the reader wants a current number, so bypass the
          // client and server caches on the way in.
          if (!usageOpen) loadUsage(true);
          setUsageOpen((o) => !o);
        }}
        aria-label="Plan usage"
        title={
          usageSupported
            ? `Plan usage: ${usageSummary(usageWindows)}${
                usageLoading ? ' (refreshing…)' : ''
              } — click for details`
            : "Plan usage — this model's provider reports no allowance"
        }
        className={`flex min-h-[36px] shrink-0 items-center rounded-md border px-1.5 py-[3px] transition-colors hover:text-text disabled:cursor-not-allowed disabled:opacity-40 ${
          usageOpen ? 'bg-border' : ''
        }`}
        style={usageBorder ? { borderColor: usageBorder } : undefined}
      >
        {/* Three rings, 5 hour outermost: the shortest window is the one that
            stops you mid-day, so it gets the most room. */}
        <UsageRings windows={usageWindows} />
      </button>
    ),
    permissions: (
      <button
        type="button"
        onClick={() => openTools('perms')}
        aria-label="Permission mode"
        title={`${permissionMeta(permissionMode).title} — click to change`}
        className={`flex min-h-[36px] shrink-0 items-center rounded-md border px-2.5 py-1 transition-colors hover:text-text ${permissionMeta(permissionMode).badge}`}
      >
        <IconLock className="h-3.5 w-3.5 shrink-0" />
      </button>
    ),
    tools: isDesktop ? toolsButton : null,
    tasks: isDesktop ? tasksButton : null,
    minimap: (
      <IconButton
        data-map-toggle
        onClick={() => setMapOpen((o) => !o)}
        aria-label="Toggle message map"
        title="Message map"
        disabled={userKeys.length <= 1}
        className={`h-9! w-9! shrink-0 rounded-md! border border-border ${mapOpen ? 'text-accent' : ''} disabled:opacity-40`}
      >
        <IconMap className="h-4 w-4" />
      </IconButton>
    ),
  };

  return (
    <DelegateOpenContext.Provider value={openDelegate}>
    <ImageOpenContext.Provider value={openLightbox}>
    <ProviderUsageContext.Provider value={usage}>
    <div className="relative flex h-full min-h-0 flex-col">
      {llmReady && (
        <div className="shrink-0 px-3 py-1.5 md:px-4">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setModelPickerOpen(true)}
              aria-label="Choose model"
              title={`Model: ${modelLabel}`}
              className="flex min-h-[36px] min-w-0 flex-1 items-center gap-2 rounded-md border border-border bg-surface px-2.5 py-1 text-left transition-colors focus:border-subtle"
            >
              <IconModel className="hidden h-3.5 w-3.5 shrink-0 text-dim sm:block" />
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-text">
                {modelLabel}
              </span>
              <IconChevronDown className="hidden h-3.5 w-3.5 shrink-0 text-faint sm:block" />
            </button>
            {/* Order and visibility come from Settings → Appearance; four is
                the cap, and the model name takes whatever they leave. */}
            {visibleComposerButtons(composerLayout).map((id) => (
              <Fragment key={id}>{composerButtons[id]}</Fragment>
            ))}
          </div>
        </div>
      )}

      <div className="relative min-h-0 flex-1">
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="fade-y h-full overflow-y-auto px-3 py-4 [overflow-anchor:none] [scrollbar-gutter:stable] md:px-4"
      >
        {loadError && (
          <div className="mx-auto max-w-2xl">
            <ErrorBox message={loadError} />
            <div className="mt-3 flex justify-center">
              <Button variant="outline" onClick={() => void load()}>
                Retry
              </Button>
            </div>
          </div>
        )}
        {permPrompt && streaming && (
          <div className="mx-auto mb-3 w-full max-w-2xl rounded-lg border border-amber-900/60 bg-amber-950/30 p-3 text-sm">
            <div className="flex items-start gap-2">
              <IconWrench className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
              <div className="min-w-0 flex-1">
                <p className="text-text">
                  Allow the agent to run <code className="font-mono">{permPrompt.tool}</code>?
                </p>
                {permPrompt.detail && (
                  <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-subtle">
                    {permPrompt.detail}
                  </pre>
                )}
              </div>
            </div>
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              <Button
                variant="outline"
                className="h-8 px-3 text-xs"
                onClick={() => void respondPerm(true)}
              >
                Allow
              </Button>
              <Button
                variant="ghost"
                className="h-8 px-3 text-xs"
                onClick={() => void respondPerm(false)}
              >
                Deny
              </Button>
            </div>
          </div>
        )}
        {showSkeleton && (
          // First open of a chat with no cached transcript: show its shape
          // rather than an empty pane, so the wait reads as loading instead of
          // a chat with nothing in it.
          <div className="mx-auto flex w-full max-w-2xl animate-pulse flex-col gap-3" aria-busy="true">
            <div className="ml-auto h-9 w-1/2 rounded-2xl bg-border/60" />
            <div className="flex flex-col gap-1.5">
              <div className="h-3 w-24 rounded bg-border/50" />
              <div className="h-3 w-11/12 rounded bg-border/40" />
              <div className="h-3 w-9/12 rounded bg-border/40" />
            </div>
            <div className="ml-auto h-9 w-2/5 rounded-2xl bg-border/60" />
            <div className="flex flex-col gap-1.5">
              <div className="h-3 w-32 rounded bg-border/50" />
              <div className="h-3 w-10/12 rounded bg-border/40" />
            </div>
          </div>
        )}
        {!loading && !loadError && !showSkeleton && items.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
            <p className="text-sm font-medium text-text">What do you want to build?</p>
            <p className="max-w-[260px] text-xs text-faint">
              Describe your app and v1 will generate it. You can keep iterating in this chat.
            </p>
          </div>
        )}
        {/* Rows already on screen are never hidden for a reload: replacing them
            in place (same keys) is invisible, unmounting them is not. */}
        {items.length > 0 && (
          <div ref={contentRef} className="mx-auto flex max-w-2xl flex-col gap-3">
            {(() => {
              // Group a run of assistant rounds into one work collapse: the
              // reasoning and tool calls up to the next round that says
              // something. The text that round wrote renders right below the
              // group (matching MessageRow's tools-then-text order), so a
              // comment lands between the tool calls it follows and the ones
              // after it instead of at the end of the whole turn.
              const live = streaming || runActive || resuming;
              const lastMsgIdx = (() => {
                for (let i = items.length - 1; i >= 0; i--) {
                  if (items[i].kind === 'msg') return i;
                }
                return -1;
              })();
              const rows: ReactNode[] = [];
              const renderMessage = (it: Item, i: number, shown: Item = it) => (
                <div key={it.key} data-msg-key={it.key}>
                  <MessageRow
                    item={shown}
                    isLast={i === lastMsgIdx}
                    streaming={live}
                    live={live}
                    turnEnd={turnEndKeys.has(it.key)}
                    validTag={validTag}
                    resolveImage={resolveImage}
                    onEdit={editUserMessage}
                    onRewind={requestRewind}
                    onRegenerate={regenerate}
                    onRetrySend={sendText}
                    retryText={
                      it.kind === 'msg' && it.role === 'error'
                        ? lastUserTextBefore(items, i)
                        : undefined
                    }
                    canContinue={
                      it.kind === 'msg' && it.role === 'error' && partialBefore(items, i)
                    }
                    onEditStart={setItemEditing}
                    onImageClick={openLightbox}
                    onDiagramClick={openDiagram}
                    onFileClick={openFile}
                    onAskAnswered={onAskAnswered}
                    onOpenBackground={openBackgroundOutput}
                    currency={currency}
                  />
                </div>
              );
              // A round that reasoned or called a tool belongs to the turn's
              // work group; its text is stripped there and shown as its own row.
              const isWork = (d: CollapseData) =>
                d.calls.length + d.results.length > 0 ||
                d.ask != null ||
                !!d.reasoning ||
                !!d.background;
              // A live tool or ask row is the turn's work too — a reload carries
              // it on the assistant message, so during a run it used to be the
              // one thing that could not join the turn's group and drew its own
              // card instead. Mapping it to the same shape means as many rounds
              // as the turn takes collapse into ONE group, live or reloaded.
              const workOf = (it: Item): CollapseData | null => {
                if (it.kind === 'tool') {
                  return {
                    calls: [
                      {
                        name: it.name,
                        detail: it.call ?? it.detail,
                        attachments: it.attachments,
                      },
                    ],
                    results:
                      it.running || isNoiseResult(it.detail)
                        ? []
                        : [
                            {
                              name: it.name,
                              detail: it.detail,
                              display: it.display,
                              attachments: it.attachments,
                            },
                          ],
                    ask: null,
                    askCount: 0,
                  };
                }
                if (it.kind === 'ask') {
                  return {
                    calls: [],
                    results: [],
                    ask: { questions: it.questions, result: it.result, failed: it.failed },
                    askCount: it.questions.length,
                  };
                }
                const d = collapseData(it);
                return isWork(d) ? { ...d, content: undefined } : null;
              };

              let turn: { it: Item; i: number }[] = [];
              // The fold pass: the work between two spoken texts collects into
              // partWork, in order, as entries (calls/results/ask/reasoning/
              // background and text). The part boundary is every assistant
              // text row: that text — a summary — renders outside its part's
              // group, and the next part starts after it, so every summary
              // stays visible and each work run collapses on its own (one
              // collapse per turn's work, never one for the whole chat).
              let partWork: { it: Item; i: number; d: CollapseData | null }[] = [];
              const finishPartTurn = () => {
                const entries = partWork;
                partWork = [];
                if (entries.length === 0) return;
                const hasTools = entries.some(
                  (e) =>
                    e.d &&
                    (e.d.calls.length + e.d.results.length > 0 ||
                      e.d.ask != null ||
                      !!e.d.background),
                );
                const collapsed = getToolCallsCollapsed() && hasTools;
                // The summary is the part's final assistant text row (with no
                // tool calls/results/ask of its own) — the answer the reader
                // reads. Intermediate pre-tool comments fold into the collapse,
                // in chronological order, where they happened.
                const summaryIdx = pickTurnSummaryIndex(entries);
                const members: CollapseData[] = [];
                const nodes: ReactNode[] = [];
                let summary: ReactNode = null;
                entries.forEach(({ it, i, d }, k) => {
                  if (k === summaryIdx) {
                    if (it.kind !== 'msg') return; // the summary search only picks msg rows
                    summary = collapsed
                      ? renderMessage(it, i, {
                          ...it,
                          reasoning: undefined,
                          toolCalls: undefined,
                          toolResults: undefined,
                        })
                      : renderMessage(it, i);
                    // The summary's text leaves the group, but its reasoning
                    // and calls still belong there. Only while collapsed —
                    // an uncollapsed part renders the row verbatim, and a
                    // member built anyway would duplicate its reasoning in an
                    // empty group.
                    if (
                      collapsed &&
                      d &&
                      (d.calls.length + d.results.length > 0 ||
                        d.ask != null ||
                        d.reasoning ||
                        d.background)
                    ) {
                      members.push({ ...d, content: undefined });
                    }
                    nodes.push(summary);
                    return;
                  }
                  if (collapsed) {
                    if (d) members.push(d);
                  } else {
                    nodes.push(renderMessage(it, i));
                  }
                });
                if (members.length > 0) {
                  // Text entries folded in, so the group sits at the top of
                  // the part and the summary follows it.
                  nodes.unshift(
                    <div key={`group-${entries[0].it.key}`} data-msg-key={entries[0].it.key}>
                      <CollapsedToolsGroup
                        members={members}
                        active={live}
                        onAskAnswered={(answer) => void answerAsk(answer)}
                        onOpenBackground={openBackgroundOutput}
                      />
                    </div>,
                  );
                }
                if (nodes.length === 0 && summary == null) return;
                rows.push(...nodes);
              };
              const flushTurn = () => {
                if (turn.length === 0) return;
                for (const { it, i } of turn) {
                  if (it.kind !== 'msg') {
                    partWork.push({ it, i, d: workOf(it) });
                    continue;
                  }
                  // An assistant row contributes its work, its text, or both;
                  // a text-only round becomes a content-only member so the
                  // comment folds into the group at its own place. A background
                  // user row keeps its content stripped — the background row
                  // inside the group already shows that text.
                  let d = workOf(it);
                  if (it.role === 'assistant' && it.content?.trim()) {
                    d = d ? { ...d, content: it.content } : { ...collapseData(it) };
                  }
                  if (d == null) continue;
                  partWork.push({ it, i, d });
                }
                turn = [];
              };
              items.forEach((it, i) => {
                if (it.kind === 'tool' || it.kind === 'ask') {
                  // Live work rows join the turn they happened in instead of
                  // closing it — closing here is what drew one collapse per
                  // round while the chat ran, and one after it finished.
                  turn.push({ it, i });
                  return;
                }
                if (
                  it.kind === 'msg' &&
                  (it.role === 'assistant' || (it.role === 'user' && it.background))
                ) {
                  turn.push({ it, i });
                  // Every row of the turn — tools, reasoning, asks, background
                  // rows AND the turn's intermediate comments — folds into ONE
                  // group, in chronological order; only the turn's LAST text
                  // row (the summary) renders outside. Rows without text keep
                  // accumulating; a text row transfers the buffer into the
                  // open part but does not close it, so the collapse spans the
                  // whole turn, not just the work between two texts.
                  if (it.role === 'assistant' && it.content?.trim()) {
                    flushTurn();
                  }
                } else {
                  flushTurn();
                  finishPartTurn();
                  rows.push(renderMessage(it, i));
                }
              });
              flushTurn();
              finishPartTurn();
              return rows;
            })()}
            {!streaming && resuming && (
              <div className="flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-xs text-dim">
                <Spinner className="h-3.5 w-3.5 shrink-0" />
                Resuming the interrupted generation…
              </div>
            )}
          </div>
        )}
      </div>
      {userKeys.length > 1 && (
        <div
          ref={stripRef}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            scrubTo(e.clientY);
          }}
          onPointerMove={(e) => {
            if (e.buttons > 0) scrubTo(e.clientY);
          }}
          className={`absolute bottom-4 right-2 top-4 z-10 w-7 touch-none overflow-hidden rounded-full border border-border bg-bg/85 px-2 py-3 shadow-xl shadow-black/40 backdrop-blur transition-opacity duration-200 ${
            mapOpen ? 'opacity-100' : 'pointer-events-none opacity-0'
          }`}
        >
          <div className="flex h-full flex-col items-center justify-center gap-2">
            {buckets.map((b, i) => (
              <button
                key={b.key}
                type="button"
                onClick={() => jumpTo(b.key)}
                aria-label={`Jump to your message ${b.start + 1}`}
                title={`Jump to your message ${b.start + 1}`}
                style={{ width: dotSize, height: dotSize }}
                className={`shrink-0 rounded-full transition-all ${
                  currentDot === i ? 'scale-125 bg-accent' : 'bg-border-strong hover:bg-subtle'
                }`}
              />
            ))}
          </div>
        </div>
      )}
      </div>

      {showJump && (
        <div className="relative z-10 flex h-0 justify-center overflow-visible">
          <button
            type="button"
            onClick={jumpToBottom}
            aria-label="Scroll to bottom"
            title="Scroll to bottom"
            className="flex h-9 w-9 -translate-y-[calc(100%+0.75rem)] items-center justify-center rounded-full border border-border bg-surface/95 text-subtle shadow-lg backdrop-blur transition-colors hover:text-text"
          >
            <IconChevronDown className="h-4 w-4" />
          </button>
        </div>
      )}

      {localStatus && <div className="px-3 py-1 text-center text-xs text-subtle">{localStatus}</div>}
      {(queued.length > 0 || steering.length > 0) && (
        <div className="shrink-0 border-t border-accent/30 bg-bg px-2 pt-2 pb-1 md:px-3">
          <div className="mx-auto w-full max-w-2xl rounded-lg border border-accent/40 bg-surface p-2 text-xs shadow-lg shadow-black/20">
            <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[10px] font-medium uppercase tracking-wider text-faint">
              <IconSend className="h-3 w-3 text-accent" />
              Queued ({queued.length})
            </div>
            {queued.map((m, i) => (
              <div
                key={m.id}
                className="mb-1 flex items-center gap-1 rounded-md border border-border/80 bg-surface/70 px-2 py-1.5 last:mb-0"
              >
                <IconList className="h-3 w-3 shrink-0 text-faint" />
                {queueEditId === m.id ? (
                  <textarea
                    autoFocus
                    rows={2}
                    value={queueEditText}
                    onChange={(e) => setQueueEditText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        void editQueued(m.id, queueEditText);
                      } else if (e.key === 'Escape') {
                        setQueueEditing(null, '');
                      }
                    }}
                    onBlur={() => {
                      if (queueEditId === m.id) {
                        void editQueued(m.id, queueEditText);
                      }
                    }}
                    className="min-h-[52px] min-w-0 flex-1 resize-y rounded-md border border-border bg-bg px-2 py-1.5 text-xs text-text outline-none focus:border-subtle"
                  />
                ) : (
                  <>
                    {m.text ? (
                      <span className="min-w-0 flex-1 truncate text-dim">{m.text}</span>
                    ) : (
                      <span className="min-w-0 flex-1 truncate text-faint italic">Attachment only</span>
                    )}
                    {m.attachments && m.attachments.length > 0 && (
                      <span
                        title={m.attachments.map((a) => a.name).join(', ')}
                        className="flex shrink-0 items-center gap-0.5 rounded border border-border/80 px-1 py-0.5 text-[10px] text-faint"
                      >
                        <IconPaperclip className="h-2.5 w-2.5" />
                        {m.attachments.length}
                      </span>
                    )}
                  </>
                )}
                {queued.length > 1 && (
                  <span className="flex shrink-0 flex-col">
                    <button
                      type="button"
                      onClick={() => void moveQueued(i, -1)}
                      disabled={i === 0}
                      aria-label="Move up"
                      title="Move up"
                      className="flex h-4 w-5 items-center justify-center rounded text-faint transition-colors hover:text-text disabled:opacity-30"
                    >
                      <IconChevronUp className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void moveQueued(i, 1)}
                      disabled={i === queued.length - 1}
                      aria-label="Move down"
                      title="Move down"
                      className="flex h-4 w-5 items-center justify-center rounded text-faint transition-colors hover:text-text disabled:opacity-30"
                    >
                      <IconChevronDown className="h-3 w-3" />
                    </button>
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => {
                    if (queueEditId === m.id) {
                      setQueueEditing(null, '');
                    } else {
                      setQueueEditing(m.id, m.text);
                    }
                  }}
                  aria-label="Edit queued message"
                  title="Edit"
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-border hover:text-text"
                >
                  <IconPencil className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => void deleteQueued(m.id)}
                  disabled={queueEditId === m.id}
                  aria-label="Delete queued message"
                  title="Delete queued message"
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-border hover:text-red-400 disabled:opacity-40"
                >
                  <IconTrash className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => void steerQueued(m.id)}
                  disabled={queueEditId === m.id}
                  aria-label="Steer now"
                  title="Steer into the current run — picked up as soon as the current tool call finishes"
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-accent/40 text-accent transition-colors hover:bg-accent/10 disabled:opacity-40"
                >
                  <IconSend className="h-3 w-3" />
                </button>
              </div>
            ))}
            {steering.length > 0 && (
              <>
                <div className="mt-2 mb-1 flex items-center gap-1.5 px-1 text-[10px] font-medium uppercase tracking-wider text-accent">
                  <IconSend className="h-3 w-3 text-accent" />
                  Steering
                </div>
                {steering.map((m) => (
                  <div
                    key={m.id}
                    className="mb-1 flex items-center gap-1.5 rounded-md border border-accent/40 bg-accent/5 px-2 py-1.5 last:mb-0"
                  >
                    <Spinner className="h-3 w-3 shrink-0 text-accent" />
                    <span className="min-w-0 flex-1 truncate text-dim">
                      {m.text || <span className="italic text-faint">Attachment only</span>}
                    </span>
                    {m.attachments && m.attachments.length > 0 && (
                      <span
                        title={m.attachments.map((a) => a.name).join(', ')}
                        className="flex shrink-0 items-center gap-0.5 rounded border border-accent/30 px-1 py-0.5 text-[10px] text-accent/80"
                      >
                        <IconPaperclip className="h-2.5 w-2.5" />
                        {m.attachments.length}
                      </span>
                    )}
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
      )}
      {llmReady === true ? (
        <div
          className={
            expanded
              ? 'absolute inset-0 z-20 flex flex-col bg-bg px-2 pt-2 pb-1'
              : 'mt-auto shrink-0 px-2 pt-2 pb-1 md:p-3'
          }
        >
          <div className={`relative flex flex-col gap-2 ${expanded ? 'min-h-0 flex-1' : ''}`}>
            {bgRunning.length > 0 && (
              <button
                type="button"
                onClick={openBackgroundTasks}
                title="View or cancel background tasks"
                className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-amber-300/25 bg-amber-300/5 px-2.5 py-1 text-left text-[11px] font-medium text-amber-300/90 transition-colors hover:border-amber-300/40 hover:bg-amber-300/10"
              >
                <IconTerminal className="h-3 w-3 shrink-0 animate-pulse" />
                {bgRunning.length === 1
                  ? '1 background task running…'
                  : `${bgRunning.length} background tasks running…`}
              </button>
            )}
            {suggestions.length > 0 && (
              <div
                className={`absolute z-20 max-h-64 overflow-y-auto overscroll-contain rounded-lg border border-border bg-surface shadow-lg ${
                  expanded ? 'bottom-2 left-2 right-2' : 'inset-x-0 bottom-full mb-1'
                }`}
              >
                {suggestions.map((s, index) => (
                  <button
                    key={s.insert}
                    type="button"
                    onMouseEnter={() => setSuggestionIndex(index)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => acceptSuggestion(s)}
                    className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs ${
                      index === suggestionIndex ? 'bg-border text-text' : 'text-subtle'
                    }`}
                  >
                    <span className="min-w-0 flex-1 truncate font-mono">{s.label}</span>
                    {s.hint && (
                      <span className="max-w-[50%] shrink-0 truncate text-[10px] text-faint">
                        {s.hint}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}
            {plusOpen && (
              <>
                <button
                  type="button"
                  aria-label="Close menu"
                  className="fixed inset-0 z-20 cursor-default"
                  onClick={() => {
                    setPlusOpen(false);
                    setPlusDebug(false);
                  }}
                />
                {/* bottom-full pops above the composer normally, but the
                    expanded column is full-height, which would shoot the menu
                    off the top of the screen — anchor to the bottom there. */}
                <div
                  className={`absolute z-30 w-56 overflow-hidden rounded-lg border border-border bg-surface shadow-lg ${
                    expanded ? 'bottom-2 left-2' : 'bottom-full left-2 mb-1'
                  }`}
                >
                  <button
                    type="button"
                    disabled={!hasModel}
                    onClick={() => {
                      setPlusOpen(false);
                      fileRef.current?.click();
                    }}
                    className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-sm text-text transition-colors hover:bg-border disabled:opacity-40"
                  >
                    <IconPaperclip className="h-4 w-4 shrink-0 text-dim" />
                    {supportsImages ? 'Attach a file' : 'Attach a text file'}
                  </button>
                  {todos.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setPlusOpen(false);
                        setTodosOpen(true);
                      }}
                      className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-sm text-text transition-colors hover:bg-border"
                    >
                      <IconCheck className="h-4 w-4 shrink-0 text-dim" />
                      Todos ({todos.filter((t) => !t.done).length} left)
                    </button>
                  )}
                  {/* Collapsed, the composer has no thinking control of its
                      own, so the menu is the only way in — but the expanded
                      column shows the level inline, which makes a menu entry
                      a second door to the same room. */}
                  {expanded && (
                    <button
                      type="button"
                      disabled={thinkingOptions.length === 0}
                      title={
                        thinkingOptions.length === 0
                          ? "This model doesn't support thinking levels"
                          : 'Model thinking'
                      }
                      onClick={() => {
                        setPlusOpen(false);
                        setThinkingOpen(true);
                      }}
                      className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-sm text-text transition-colors hover:bg-border disabled:opacity-40"
                    >
                      <IconBrain className="h-4 w-4 shrink-0 text-dim" />
                      Model thinking
                    </button>
                  )}
                  {(debugEnabled || plusDebug) && (
                    <button
                      type="button"
                      onClick={() => {
                        setPlusOpen(false);
                        setPlusDebug(false);
                        void exportDiagnostics();
                      }}
                      className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-sm text-text transition-colors hover:bg-border"
                    >
                      <IconDownload className="h-4 w-4 shrink-0 text-dim" />
                      Download debug logs
                    </button>
                  )}
                  {!isDesktop && (
                    <button
                      type="button"
                      onClick={() => {
                        setPlusOpen(false);
                        setExpanded((x) => !x);
                      }}
                      className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-sm text-text transition-colors hover:bg-border"
                    >
                      {expanded ? (
                        <IconCompress className="h-4 w-4 shrink-0 text-dim" />
                      ) : (
                        <IconExpand className="h-4 w-4 shrink-0 text-dim" />
                      )}
                      {expanded ? 'Collapse composer' : 'Expand composer'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setPlusOpen(false);
                      openTools('mcp');
                    }}
                    className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-sm text-text transition-colors hover:bg-border"
                  >
                    <IconWrench className="h-4 w-4 shrink-0 text-dim" />
                    Tools, skills & permissions
                  </button>
                </div>
              </>
            )}
            {todosOpen && todos.length > 0 && (
              <>
                <button
                  type="button"
                  aria-label="Close tasks"
                  className="fixed inset-0 z-20 cursor-default"
                  onClick={() => setTodosOpen(false)}
                />
                <div
                  className={`absolute z-30 w-80 overflow-hidden rounded-lg border bg-surface ${
                    expanded
                      ? 'bottom-2 left-2 border-border-strong shadow-[0_0_24px_rgba(0,0,0,0.7)]'
                      : 'bottom-full left-2 mb-1 border-border shadow-lg'
                  }`}
                >
                  <div className="border-b border-border px-3 py-2.5">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-xs font-medium text-subtle">Plan</span>
                      <span className="text-[11px] tabular-nums text-faint">
                        {todosDone} of {todos.length}
                      </span>
                    </div>
                    <div className="mt-2 h-1 overflow-hidden rounded-full bg-border">
                      <div
                        className="h-full rounded-full bg-emerald-500 transition-[width] duration-300"
                        style={{ width: `${Math.round((todosDone / todos.length) * 100)}%` }}
                      />
                    </div>
                  </div>
                  <ul className="fade-y max-h-72 overflow-y-auto overscroll-contain py-1">
                    {todos.map((t, i) => (
                      <li
                        key={i}
                        className={`flex items-start gap-2.5 px-3 py-1.5 ${
                          i === todosActive ? 'bg-border/40' : ''
                        }`}
                      >
                        <span
                          className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                            t.done
                              ? 'border-emerald-500 bg-emerald-500 text-emerald-50'
                              : i === todosActive
                                ? 'border-emerald-500/60'
                                : 'border-border-strong'
                          }`}
                        >
                          {t.done && <IconCheck className="h-3 w-3" />}
                          {!t.done && i === todosActive && (
                            // While the run is live the current step spins, so
                            // the list says what is being worked on right now
                            // rather than only what is done.
                            streaming ? (
                              <span className="h-2.5 w-2.5 animate-spin rounded-full border border-emerald-500 border-t-transparent" />
                            ) : (
                              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                            )
                          )}
                        </span>
                        <span
                          className={`min-w-0 leading-snug ${
                            t.done
                              ? 'text-xs text-faint line-through'
                              : i === todosActive
                                ? 'text-[13px] text-text'
                                : 'text-[13px] text-subtle'
                          }`}
                        >
                          {t.title}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              </>
            )}

            {thinkingOpen && (
              <>
                <button
                  type="button"
                  aria-label="Close thinking"
                  className="fixed inset-0 z-20 cursor-default"
                  onClick={() => setThinkingOpen(false)}
                />
                <div
                  className={`absolute z-30 w-64 overflow-hidden rounded-lg border bg-surface ${
                    expanded
                      ? 'bottom-2 left-2 border-border-strong shadow-[0_0_24px_rgba(0,0,0,0.7)]'
                      : 'bottom-full left-2 mb-1 border-border shadow-lg'
                  }`}
                >
                  <div className="border-b border-border px-3 py-2 text-xs font-medium text-subtle">
                    Model thinking
                  </div>
                  <div className="px-1.5 py-1.5">
                    {thinkingOptions.length === 0 ? (
                      <p className="px-2 py-1.5 text-xs text-faint">
                        This model doesn&apos;t support thinking levels.
                      </p>
                    ) : (
                      (thinkingOffSupported ? ['off', ...thinkingOptions] : thinkingOptions).map(
                        (opt) => (
                          <button
                            key={opt}
                            type="button"
                            onClick={() => {
                              setThinking(opt);
                              persistSelection(providerId, model, opt);
                              setThinkingOpen(false);
                            }}
                            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-dim transition-colors hover:bg-border hover:text-text"
                          >
                            <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                              {thinkingDisplay === opt && (
                                <IconCheck className="h-3.5 w-3.5 text-accent" />
                              )}
                            </span>
                            <span className="capitalize">
                              {opt === 'off' ? 'Off' : opt === 'on' ? 'On' : opt}
                            </span>
                          </button>
                        ),
                      )
                    )}
                  </div>
                </div>
              </>
            )}

            {ctxOpen && (
              <>
                <button
                  type="button"
                  aria-label="Close context"
                  className="fixed inset-0 z-20 cursor-default"
                  onClick={() => setCtxOpen(false)}
                />
                <div
                  className={`absolute z-30 w-64 overflow-hidden rounded-lg border bg-surface ${
                    expanded
                      ? 'bottom-2 left-2 border-border-strong shadow-[0_0_24px_rgba(0,0,0,0.7)]'
                      : 'bottom-full left-2 mb-1 border-border shadow-lg'
                  }`}
                >
                  <div className="border-b border-border px-3 py-2 text-xs font-medium text-subtle">
                    Context
                  </div>
                  <div className="flex flex-col gap-2.5 px-3 py-2.5">
                    {ctx && !ctxLoading ? (
                      <>
                        <div className="flex items-center gap-2.5">
                          <ContextRing ctx={ctx} />
                          <div className="min-w-0 flex-1">
                            <div className="text-sm font-medium text-text">
                              {Math.round((ctx.used / ctx.budget) * 100)}% full
                            </div>
                            <div className="text-[11px] text-faint">
                              {ctx.used.toLocaleString()} of {ctx.budget.toLocaleString()} tokens
                            </div>
                          </div>
                        </div>
                        <p className="text-[11px] leading-relaxed text-faint">
                          Compaction is recommended once the conversation passes{' '}
                          {ctx.threshold.toLocaleString()} tokens — it summarizes the history to
                          free up context.
                        </p>
                        <Button
                          variant="outline"
                          className="h-8 w-full text-xs"
                          disabled={ctxCompacting}
                          onClick={() => void compactNow()}
                        >
                          {ctxCompacting ? <Spinner className="h-3.5 w-3.5" /> : 'Compact now'}
                        </Button>
                      </>
                    ) : (
                      <p className="text-xs text-faint">Loading context usage…</p>
                    )}
                  </div>
                </div>
              </>
            )}

            {usageOpen && (
              <>
                <button
                  type="button"
                  aria-label="Close usage"
                  className="fixed inset-0 z-20 cursor-default"
                  onClick={() => setUsageOpen(false)}
                />
                <div
                  className={`absolute z-30 w-64 overflow-hidden rounded-lg border bg-surface ${
                    expanded
                      ? 'bottom-2 left-2 border-border-strong shadow-[0_0_24px_rgba(0,0,0,0.7)]'
                      : 'bottom-full left-2 mb-1 border-border shadow-lg'
                  }`}
                >
                  <div className="flex items-baseline justify-between border-b border-border px-3 py-2">
                    <span className="text-xs font-medium text-subtle">Plan usage</span>
                    {usage?.provider && (
                      <span className="text-[11px] text-faint">{usage.provider}</span>
                    )}
                  </div>
                  <div className="flex flex-col gap-3 px-3 py-2.5">
                    {usageWindows.length > 0 ? (
                      <>
                        {usageWindows.map((w) => (
                          <div key={w.key}>
                            <div className="flex items-baseline justify-between gap-2">
                              <span className="text-xs text-text">{w.label}</span>
                              <span
                                className="font-mono text-xs"
                                style={{ color: usageColor(w.percent) }}
                              >
                                {Math.round(w.percent)}%
                              </span>
                            </div>
                            <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-border">
                              <div
                                className="h-full rounded-full"
                                style={{
                                  width: `${Math.min(100, Math.max(0, w.percent))}%`,
                                  background: usageColor(w.percent),
                                }}
                              />
                            </div>
                            {w.resetsAt && (
                              <div className="mt-1 text-[11px] text-faint">
                                {resetLabel(w.resetsAt)}
                              </div>
                            )}
                          </div>
                        ))}
                        {usage?.error && (
                          <p className="text-[11px] text-faint">
                            Last refresh failed: {usage.error}
                          </p>
                        )}
                      </>
                    ) : (
                      <p className="text-xs text-faint">
                        {usageLoading ? 'Loading plan usage…' : usageError(usage)}
                      </p>
                    )}
                  </div>
                </div>
              </>
            )}

            {(attachments.length > 0 || attachError) && (
              <div className="flex flex-wrap items-center gap-1.5">
                {attachments.map((a, i) => (
                  <span
                    key={a.uid}
                    className={`flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs ${
                      a.uploadError ? 'border-red-400/60 bg-surface text-red-400' : 'border-border bg-surface text-dim'
                    }`}
                    title={a.uploadError ?? (a.uploadId ? `${a.name} — uploaded` : `${a.name} — uploading…`)}
                  >
                    {a.kind === 'image' ? (
                      <button
                        type="button"
                        onClick={() =>
                          openLightbox(`data:${a.mime};base64,${a.content}`, a.name)
                        }
                        title={`Preview ${a.name}`}
                        className="shrink-0 overflow-hidden rounded transition-opacity hover:opacity-80"
                      >
                        <img
                          src={`data:${a.mime};base64,${a.content}`}
                          alt={a.name}
                          className="h-7 w-7 object-cover"
                        />
                      </button>
                    ) : (
                      <IconPaperclip className="h-3 w-3 shrink-0 text-faint" />
                    )}
                    {a.kind === 'image' ? (
                      <button
                        type="button"
                        onClick={() =>
                          openLightbox(`data:${a.mime};base64,${a.content}`, a.name)
                        }
                        title={`Preview ${a.name}`}
                        className="max-w-[140px] truncate text-left transition-colors hover:text-text"
                      >
                        {a.name}
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() =>
                          openFile(
                            `data:${a.mime || 'text/plain'};charset=utf-8,${encodeURIComponent(a.content)}`,
                            a.name,
                          )
                        }
                        title={`Preview ${a.name}`}
                        className="max-w-[140px] truncate text-left transition-colors hover:text-text"
                      >
                        {a.name}
                      </button>
                    )}
                    {!a.uploadId && !a.uploadError && (
                      <span className="shrink-0 tabular-nums text-[10px] text-faint">
                        {Math.round(a.progress * 100)}%
                      </span>
                    )}
                    {a.uploadError && (
                      <span className="shrink-0 text-[10px]" title={a.uploadError}>
                        !
                      </span>
                    )}
                    <button
                      type="button"
                      aria-label={`Remove ${a.name}`}
                      onClick={() => {
                        // Removing a chip also drops the file the server is
                        // holding for it, so an abandoned attachment does not
                        // wait out the cleanup window.
                        if (a.uploadId) void deleteUploads(projectId, [a.uploadId]);
                        setAttachments((prev) => prev.filter((_, j) => j !== i));
                      }}
                      className="text-faint transition-colors hover:text-text"
                    >
                      <IconX className="h-3 w-3" />
                    </button>
                  </span>
                ))}
                {uploading && <span className="text-xs text-faint">Uploading…</span>}
                {attachError && <span className="text-xs text-red-400">{attachError}</span>}
              </div>
            )}
            {/* The track is a sibling of the clipped composer box so nothing
                masks it (see TrackBorder). */}
            <div className={`relative ${expanded ? 'flex min-h-0 flex-1 flex-col' : ''}`}>
              <div
                className={`flex min-w-0 gap-1.5 overflow-hidden rounded-xl border border-border-strong bg-surface p-1.5 transition-colors focus-within:border-subtle md:gap-2 md:p-2 ${
                  expanded ? 'min-h-0 flex-1 flex-col' : 'items-end'
                }`}
              >
                <input
                  ref={fileRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    void addFiles(e.target.files);
                    e.target.value = '';
                  }}
                />
                {expanded ? (
                  <>
                    <div className="flex shrink-0 items-center justify-between">
                      <div className="flex items-center gap-1.5">
                        {toolsButton}
                        {attachButton}
                        {tasksButton}
                        {thinkingIconButton}
                        {collapseButton}
                      </div>
                      <div className="flex items-center gap-1.5">
                        {stopButton}
                        {queueButton}
                        {sendButton}
                      </div>
                    </div>
                    {textField}
                  </>
                ) : (
                  <>
                    {isDesktop ? (
                      <>
                        {attachButton}
                        {plusButton}
                      </>
                    ) : (
                      plusButton
                    )}
                    {textField}
                    {stopButton}
                    {queueButton}
                    {sendButton}
                  </>
                )}
              </div>
              {(streaming || runActive) && <TrackBorder ts={track} id="v1-track-grad" />}
            </div>
          </div>
        </div>
      ) : llmReady === false ? (
        <div className="shrink-0 border-t border-border p-2.5 md:p-3">
          <div className="mx-auto flex max-w-2xl flex-col items-center gap-3 rounded-xl border border-border-strong bg-surface px-4 py-5 text-center">
            <p className="text-sm text-text">
              No AI provider configured — set an API key and model in Settings to start building.
            </p>
            <Button
              onClick={() => navigate('/settings', { state: { from: `/project/${projectId}${window.location.search}` } })}
              className="min-h-11 md:min-h-9"
            >
              Open Settings
            </Button>
          </div>
        </div>
      ) : (
        <div className="shrink-0 border-t border-border p-2.5 md:p-3">
          <div className="mx-auto flex max-w-2xl items-center justify-center gap-2 rounded-xl border border-border-strong bg-surface px-4 py-5 text-sm text-dim">
            <Spinner className="h-4 w-4" />
            Loading…
          </div>
        </div>
      )}

      <Dialog
        open={toolsOpen}
        onClose={() => setToolsOpen(false)}
        title="Tools & permissions"
        wide
        fixedBody
        align="top"
        fullScreen
        translucent
      >
        <ToolSettings
          key={toolsTab}
          initialTab={toolsTab}
          initialPermissionMode={permissionMode}
          onPermissionModeChange={setPermissionMode}
          onPermissionSaved={(m) => {
            setPermissionMode(m);
            setToolsOpen(false);
          }}
        />
      </Dialog>

      <ModelPicker
        open={modelPickerOpen}
        onClose={() => setModelPickerOpen(false)}
        providers={providers}
        providerId={providerId}
        model={model}
        models={catalogModels}
        onProviderChange={changeProvider}
        onModelChange={changeModel}
      />

      <SessionsModal
        open={sessionsOpen}
        onClose={() => onSessionsOpenChange(false)}
        sessions={sessions}
        activeId={sessionId}
        onSwitch={(id) => {
          setSessionId(id);
          rememberSession(id);
        }}
        onNew={() => void createNewSession()}
        onRename={(id, name) => {
          setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, name } : s)));
          void api.renameSession(projectId, id, name).catch(() => {});
        }}
        onArchive={(id) => {
          setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, archived: true } : s)));
          void api.archiveSession(projectId, id).catch(() => {});
        }}
        onUnarchive={(id) => {
          setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, archived: false } : s)));
          void api.unarchiveSession(projectId, id).catch(() => {});
        }}
        onDelete={(id) => {
          setSessions((prev) => prev.filter((s) => s.id !== id));
          void api.deleteSession(projectId, id).catch(() => {});
        }}
        creating={creatingSession}
      />

      <Dialog
        open={confirmStopOpen}
        onClose={() => setConfirmStopOpen(false)}
        title="Stop generating?"
      >
        <p className="text-sm text-dim">
          The run stops where it is. Everything already written to the transcript is kept, and
          any background commands it started keep running.
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setConfirmStopOpen(false)}>
            Cancel
          </Button>
          <Button
            variant="danger"
            onClick={() => {
              setConfirmStopOpen(false);
              stop();
            }}
          >
            Stop
          </Button>
        </div>
      </Dialog>

      <Dialog
        open={rewindTarget !== null}
        onClose={() => setRewindTarget(null)}
        title="Approve rewind"
      >
        <p className="text-sm text-dim">
          Rewind the chat to{' '}
          <span className="font-medium text-text">
            &ldquo;{rewindTarget?.text.slice(0, 80)}
            {rewindTarget && rewindTarget.text.length > 80 ? '…' : ''}&rdquo;
          </span>
          ? Everything after this message will be removed from the conversation. This cannot be
          undone.
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setRewindTarget(null)}>
            Cancel
          </Button>
          <Button
            variant="danger"
            onClick={() => {
              const t = rewindTarget;
              setRewindTarget(null);
              if (t) void rewindTo(t.key);
            }}
          >
            Rewind
          </Button>
        </div>
      </Dialog>

      {lightbox && (
        <ImageLightbox url={lightbox.url} name={lightbox.name} onClose={() => setLightbox(null)} />
      )}
      {diagram && (
        <DiagramDialog svg={diagram.svg} code={diagram.code} onClose={() => setDiagram(null)} />
      )}

      {fileView && (
        <FileViewer url={fileView.url} name={fileView.name} onClose={() => setFileView(null)} />
      )}

      <BackgroundTasksModal
        open={bgTasksOpen}
        onClose={() => setBgTasksOpen(false)}
        projectId={projectId}
        sessionId={sessionId}
        output={bgTaskOutput}
      />

      {delegateConv && (
        <DelegateTranscriptDialog
          open
          onClose={() => setDelegateConv(null)}
          projectId={projectId}
          conversationId={delegateConv}
        />
      )}
    </div>
    </ProviderUsageContext.Provider>
    </ImageOpenContext.Provider>
    </DelegateOpenContext.Provider>
  );
}
