import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api';
import type { ChatSession, GitHubRepo, Project, Provider, ProviderModel, SavedProvider } from '../types';
import { errMsg, findCatalogModel, findProviderForModel, humanizeModelId, modelMatches, normalizeBaseURL, timeAgo } from '../utils';
import { markSessionUnused } from '../sessionCleanup';
import { freshThinkingLevel } from '../thinking';
import { Button, Dialog, ErrorBox, IconButton, Input, Spinner } from '../components/ui';
import ModelPicker from '../components/ModelPicker';
import SessionsModal from '../components/SessionsModal';
import {
  IconArchive,
  IconChat,
  IconChevronDown,
  IconDots,
  IconFlask,
  IconGitHub,
  IconLogout,
  IconModel,
  IconPlus,
  IconSettings,
  IconTrash,
} from '../components/icons';

// When a session row shows a time it is when the agent last finished a turn, not
// when the thread was created: on a project used for weeks, the creation date
// says nothing about which session was last worked in. A session that has never
// had a turn falls back to its creation time.
function lastTurnISO(s: ChatSession): string {
  const secs = s.lastTurnAt && s.lastTurnAt > 0 ? s.lastTurnAt : s.createdAt;
  return new Date(secs * 1000).toISOString();
}

// A session's recency is its last completed turn, falling back to when it was
// created (a session that has never had a turn still has a place in the list).
function sessionRecency(s: ChatSession): number {
  return s.lastTurnAt && s.lastTurnAt > 0 ? s.lastTurnAt : s.createdAt;
}

function CardMenu({
  onNewSession,
  onArchived,
  onArchiveProject,
  onDelete,
}: {
  onNewSession: () => void;
  onArchived: () => void;
  onArchiveProject: () => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    // The dashboard list scrolls and each card clips its corners, so an
    // in-flow menu would be cut off. Anchor a fixed menu to the button and
    // render it in a portal so no ancestor's overflow can clip it. Flip it
    // above the button when it would run off the bottom of the viewport.
    const MENU_H = 165;
    const r = anchorRef.current?.getBoundingClientRect();
    if (r) {
      const openUp = r.bottom + 4 + MENU_H > window.innerHeight;
      setPos({
        top: openUp ? Math.max(4, r.top - MENU_H - 4) : r.bottom + 4,
        right: Math.max(4, window.innerWidth - r.right),
      });
    }
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (anchorRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    // A fixed menu would detach from its button if the list scrolled, so close
    // it rather than letting it drift.
    const onMove = () => setOpen(false);
    document.addEventListener('mousedown', onDoc);
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
    };
  }, [open]);

  return (
    <>
      <span ref={anchorRef} className="inline-flex">
        <IconButton
          aria-label="Project menu"
          className="h-8 w-8 md:h-7 md:w-7"
          onClick={(e) => {
            e.preventDefault();
            toggle();
          }}
        >
          <IconDots className="h-4 w-4" />
        </IconButton>
      </span>
      {open && pos &&
        createPortal(
          <div
            ref={menuRef}
            style={{ top: pos.top, right: pos.right }}
            className="fixed z-50 w-40 overflow-hidden rounded-lg border border-border bg-bg py-1 shadow-xl"
          >
            <button
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-text hover:bg-border"
              onClick={(e) => {
                e.preventDefault();
                setOpen(false);
                onNewSession();
              }}
            >
              <IconPlus className="h-4 w-4" />
              New session
            </button>
            <button
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-text hover:bg-border"
              onClick={(e) => {
                e.preventDefault();
                setOpen(false);
                onArchived();
              }}
            >
              <IconArchive className="h-4 w-4" />
              Archived sessions
            </button>
            <button
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-text hover:bg-border"
              onClick={(e) => {
                e.preventDefault();
                setOpen(false);
                onArchiveProject();
              }}
            >
              <IconArchive className="h-4 w-4" />
              Archive project
            </button>
            <button
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-red-400 hover:bg-border"
              onClick={(e) => {
                e.preventDefault();
                setOpen(false);
                onDelete();
              }}
            >
              <IconTrash className="h-4 w-4" />
              Delete
            </button>
          </div>,
          document.body,
        )}
    </>
  );
}

function SessionRow({
  projectId,
  session: s,
  activeSessionIds,
  onArchive,
  onMakePermanent,
}: {
  projectId: string;
  session: ChatSession;
  activeSessionIds: Set<string>;
  onArchive: (s: ChatSession) => void;
  // Only passed for scratch-chat rows: converts the row's project into a
  // permanent one so the idle auto-archive stops sweeping it.
  onMakePermanent?: () => void;
}) {
  return (
    // The archive button is a sibling of the link, not a child: a button
    // nested inside an anchor is invalid, and its click would open the chat
    // instead of archiving it.
    <li className="flex items-center border-b border-border/60 pr-1.5 last:border-0">
      <Link
        to={`/project/${projectId}?session=${s.id}`}
        className="flex min-w-0 flex-1 items-center gap-2 px-4 py-2.5 transition-colors hover:bg-bg/60"
      >
        <IconChat className="h-3.5 w-3.5 shrink-0 text-faint" />
        <span
          className={`min-w-0 flex-1 truncate text-sm ${
            activeSessionIds.has(s.id) ? 'text-accent' : 'text-dim'
          }`}
        >
          {s.name}
        </span>
        {activeSessionIds.has(s.id) ? (
          // The spinner says everything a timestamp would and more,
          // so it replaces the time rather than sitting beside it.
          <span
            className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-accent"
            title="A chat turn is running in this session"
          >
            <Spinner className="h-3 w-3" />
            running
          </span>
        ) : (
          <span className="shrink-0 text-xs text-faint">{timeAgo(lastTurnISO(s))}</span>
        )}
      </Link>
      {/* Small and quiet until hovered: every row carries one, so on a long
          dashboard a loud button would compete with the chat names. */}
      {onMakePermanent && (
        <button
          type="button"
          onClick={onMakePermanent}
          title={`Keep ${s.name} permanently`}
          aria-label={`Keep ${s.name} permanently`}
          className="ml-1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-border hover:text-text focus-visible:bg-border focus-visible:text-text md:h-6 md:w-6"
        >
          <IconFlask className="h-3.5 w-3.5" />
        </button>
      )}
      <button
        type="button"
        onClick={() => onArchive(s)}
        title={`Archive ${s.name}`}
        aria-label={`Archive ${s.name}`}
        className="ml-1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-border hover:text-text focus-visible:bg-border focus-visible:text-text md:h-6 md:w-6"
      >
        <IconArchive className="h-3.5 w-3.5" />
      </button>
    </li>
  );
}

function ProjectCard({
  project: p,
  sessions,
  activeSessionIds,
  onNewSession,
  onArchived,
  onArchiveProject,
  onDelete,
  onArchiveSession,
}: {
  project: Project;
  sessions: ChatSession[];
  activeSessionIds: Set<string>;
  onNewSession: () => void;
  onArchived: () => void;
  onArchiveProject: () => void;
  onDelete: () => void;
  onArchiveSession: (s: ChatSession) => void;
}) {
  return (
    <section className="rounded-xl border border-border bg-surface">
      <div className="flex items-center gap-2 rounded-t-xl border-b border-border px-4 py-1">
        {/* A preview that is switched off is not stopped, it is absent:
            saying so would report a state the project does not have. */}
        {!p.previewDisabled && (
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${
              p.preview.running ? 'bg-emerald-500' : 'bg-border-strong'
            }`}
            title={p.preview.running ? 'Preview running' : 'Preview stopped'}
          />
        )}
        {/* The title labels the group; it is not a target. Opening
            a project without picking a session is never what you
            meant, and the rows beneath are the sessions. */}
        <span className="min-w-0 flex-1 truncate font-medium text-text">{p.name}</span>
        {p.updatedAt && <span className="shrink-0 text-xs text-faint">{timeAgo(p.updatedAt)}</span>}
        <CardMenu
          onNewSession={onNewSession}
          onArchived={onArchived}
          onArchiveProject={onArchiveProject}
          onDelete={onDelete}
        />
      </div>
      <ul className="overflow-hidden rounded-b-xl">
        {sessions.length === 0 && (
          <li className="px-4 py-2.5 text-xs text-faint">No sessions yet</li>
        )}
        {sessions.map((s) => (
          <SessionRow
            key={s.id}
            projectId={p.id}
            session={s}
            activeSessionIds={activeSessionIds}
            onArchive={onArchiveSession}
          />
        ))}
      </ul>
    </section>
  );
}

function NewProjectDialog({
  open,
  onClose,
  initialEphemeral = false,
}: {
  open: boolean;
  onClose: () => void;
  initialEphemeral?: boolean;
}) {
  const navigate = useNavigate();
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Optional model selection for the first message: provider, model, thinking.
  const [providers, setProviders] = useState<SavedProvider[]>([]);
  const [providerId, setProviderId] = useState('');
  const [model, setModel] = useState('');
  const [thinking, setThinking] = useState('');
  const [defaultThinking, setDefaultThinking] = useState('');
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  // Thinking levels for the selected model, fetched from the provider.
  const [thinkingLevels, setThinkingLevels] = useState<string[]>([]);
  const [thinkingOff, setThinkingOff] = useState(false);
  // models.dev catalog + the active base URL, for the model picker.
  const [catalog, setCatalog] = useState<Provider[]>([]);
  const [baseURL, setBaseURL] = useState('');
  // The account's configured models (id + display name). A model that the
  // catalog does not know still has a name here.
  const [settingsModels, setSettingsModels] = useState<ProviderModel[]>([]);
  // Ephemeral scratch chat: grouped separately and auto-archived.
  const [ephemeral, setEphemeral] = useState(initialEphemeral);
  // Set once the user picks a provider or model, so the catalog arriving late
  // does not move their selection.
  const selectionTouched = useRef(false);

  useEffect(() => {
    if (open) {
      selectionTouched.current = false;
      setDescription('');
      setEphemeral(initialEphemeral);
      setError(null);
      setBusy(false);
      setProviderId('');
      setModel('');
      setThinking('');
      setDefaultThinking('');
      setThinkingLevels([]);
      setThinkingOff(false);
      setCatalog([]);
      setSettingsModels([]);
      api
        .getSettings()
        .then((s) => {
          // Disabled providers are filtered out here (not just hidden in the
          // picker): the default would otherwise land on one the server refuses.
          const usable = (s.llm.providers ?? []).filter((p) => !p.disabled);
          setProviders(usable);
          setProviderId(usable[0]?.id ?? '');
          // The default model, not the plain one: a new project should start on
          // the model the user chose as their default, and this is the picker
          // whose value rides along as the project's initialModel.
          setModel(s.llm.defaultModel ?? s.llm.model);
          setBaseURL(s.llm.baseURL);
          setSettingsModels(s.llm.models ?? []);
          setDefaultThinking(s.defaultThinking ?? '');
          setThinking(s.defaultThinking ?? '');
        })
        .catch(() => {});
      api
        .getProviders()
        .then((r) => setCatalog(r.providers))
        .catch(() => {});
    }
  }, [open, initialEphemeral]);

  // Models for the selected provider (or the active base URL for "custom"),
  // unioned across catalog entries that share the base URL. The account's own
  // configured models are folded in for the active base URL, so a model the
  // catalog does not know still appears (with its configured name).
  const modelList = useMemo(() => {
    const target = providers.find((p) => p.id === providerId)?.baseURL || baseURL;
    if (!target) return [] as ProviderModel[];
    const out: ProviderModel[] = [];
    const seen = new Set<string>();
    for (const p of catalog) {
      if (normalizeBaseURL(p.baseURL) !== normalizeBaseURL(target)) continue;
      for (const m of p.models) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        out.push(m);
      }
    }
    if (target === baseURL) {
      for (const m of settingsModels) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        out.push(m);
      }
    }
    return out;
  }, [catalog, providers, providerId, baseURL, settingsModels]);

  // The picker stores a model id; show the catalog's human title when there is
  // one, then the account's configured name, and a humanized id only as a last
  // resort, so the button never shows a raw id when a name exists.
  const selectedModelName = useMemo(() => {
    if (!model) return '';
    const hit = findCatalogModel(catalog, model);
    if (hit) return hit.name || hit.id;
    const configured = settingsModels.find((m) => modelMatches(m.id, model));
    if (configured) return configured.name || configured.id;
    return humanizeModelId(model);
  }, [catalog, model, settingsModels]);

  // A new project starts on the default model, which may belong to any saved
  // provider. Once the catalog is in, point the picker at the provider that
  // actually owns it: the catalog match first, then the provider sitting on the
  // active base URL (the model may be uncatalogued), then leave the first
  // provider. A selection the user already made wins.
  useEffect(() => {
    if (!open || selectionTouched.current || !model) return;
    const hit =
      findProviderForModel(providers, catalog, model) ??
      providers.find((p) => p.baseURL && p.baseURL === baseURL) ??
      null;
    if (hit) setProviderId(hit.id);
  }, [open, catalog, providers, model, baseURL]);

  // Thinking levels follow the model: fetched from the provider, like the
  // chat's thinking popup. An inapplicable selection resets to the account
  // default (or the model's lowest level).
  useEffect(() => {
    if (!model.trim()) {
      setThinkingLevels([]);
      setThinkingOff(false);
      return;
    }
    let active = true;
    api
      .providerThinking(providerId, model)
      .then((r) => {
        if (!active) return;
        const levels = (r.levels ?? []).filter((l) => l !== 'none');
        const off = r.off ?? false;
        setThinkingLevels(levels.length > 0 ? levels : ['on']);
        setThinkingOff(off);
        setThinking((prev) => {
          const opts = off ? ['off', ...levels] : levels;
          if (prev === '' || opts.includes(prev)) return prev;
          // The same rule the chat uses: a default this model does not offer
          // escalates to the next level up rather than dropping to the lowest
          // level the model happens to have.
          return freshThinkingLevel(defaultThinking, { levels: opts, off });
        });
      })
      .catch(() => {
        if (active) {
          setThinkingLevels([]);
          setThinkingOff(false);
        }
      });
    return () => {
      active = false;
    };
  }, [providerId, model, defaultThinking]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const text = description.trim();
    if (!text) {
      setError('Tell me what you want to create.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const p = await api.createProject({ description: text, ephemeral });
      navigate(`/project/${p.id}`, {
        state: {
          prompt: text,
          providerId: providerId || undefined,
          model: model.trim() || undefined,
          thinking: thinking || undefined,
        },
      });
    } catch (err) {
      setError(errMsg(err));
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} title="New project">
      <form onSubmit={submit} className="flex flex-col gap-3">
        <textarea
          autoFocus
          rows={4}
          placeholder="Describe what to build…"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          onFocus={(e) => {
            // Safari parks the caret at the end of a wrapped placeholder, so it
            // renders on the last line until the first keystroke. Pin it to the
            // start when the field is empty (both now and after layout).
            const ta = e.currentTarget;
            if (ta.value) return;
            ta.setSelectionRange(0, 0);
            requestAnimationFrame(() => {
              if (!ta.value) ta.setSelectionRange(0, 0);
            });
          }}
          className="w-full resize-y rounded-lg border border-border-strong bg-surface px-3 py-2 text-sm text-text outline-none transition-colors focus:border-subtle"
        />
        <p className="-mt-2 text-xs text-faint">
          e.g. a landing page for a coffee shop with a menu and a contact form
        </p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setModelPickerOpen(true)}
            className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md border border-border bg-surface px-2 text-sm text-text transition-colors hover:border-border-strong"
          >
            <IconModel className="hidden h-3.5 w-3.5 shrink-0 text-dim sm:block" />
            <span
              className={`min-w-0 flex-1 truncate text-left ${selectedModelName ? 'text-sm' : 'font-mono text-xs'}`}
            >
              {selectedModelName || model || 'Select a model'}
            </span>
            <IconChevronDown className="hidden h-3.5 w-3.5 shrink-0 text-faint sm:block" />
          </button>
          <select
            value={thinking}
            onChange={(e) => setThinking(e.target.value)}
            disabled={thinkingLevels.length === 0}
            className="h-8 w-28 shrink-0 rounded-md border border-border bg-surface px-1.5 text-sm text-text outline-none transition-colors focus:border-subtle disabled:opacity-60"
          >
            <option value="">Lowest</option>
            {thinkingOff && <option value="off">Off</option>}
            {thinkingLevels.map((lvl) => (
              <option key={lvl} value={lvl}>
                {lvl === 'on' ? 'On' : lvl === 'off' ? 'Off' : lvl.charAt(0).toUpperCase() + lvl.slice(1)}
              </option>
            ))}
          </select>
        </div>
        <label className="flex items-start gap-2 text-sm text-dim">
          <input
            type="checkbox"
            checked={ephemeral}
            onChange={(e) => setEphemeral(e.target.checked)}
            className="mt-0.5 h-4 w-4 shrink-0 rounded border-border-strong accent-primary"
          />
          <span>
            Ephemeral chat
            <span className="block text-xs text-faint">
              Grouped at the top and hidden 24h after your last message.
            </span>
          </span>
        </label>
        {error && <ErrorBox message={error} className="mt-3" />}
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? <Spinner className="h-4 w-4" /> : 'Create project'}
          </Button>
        </div>
      </form>
      <ModelPicker
        open={modelPickerOpen}
        onClose={() => setModelPickerOpen(false)}
        providers={providers}
        providerId={providerId}
        model={model}
        models={modelList}
        onProviderChange={(id) => {
          selectionTouched.current = true;
          setProviderId(id);
          const p = providers.find((x) => x.id === id);
          if (p && p.model) setModel(p.model);
        }}
        onModelChange={(m) => {
          selectionTouched.current = true;
          setModel(m);
        }}
      />
    </Dialog>
  );
}

function ImportDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [repos, setRepos] = useState<GitHubRepo[] | null>(null);
  const [reposError, setReposError] = useState<string | null>(null);
  const [importingRepo, setImportingRepo] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setUrl('');
    setName('');
    setError(null);
    setBusy(false);
    setRepos(null);
    setReposError(null);
    setImportingRepo(null);
    api
      .listGitHubRepos()
      .then(setRepos)
      .catch((e) => setReposError(errMsg(e)));
  }, [open]);

  const doImport = async (repoUrl: string, repoName?: string) => {
    setBusy(true);
    setError(null);
    try {
      const p = await api.importProject(repoUrl, repoName);
      navigate(`/project/${p.id}`);
    } catch (err) {
      setError(errMsg(err));
      setBusy(false);
      setImportingRepo(null);
    }
  };

  const submitManual = (e: FormEvent) => {
    e.preventDefault();
    if (!url.trim()) {
      setError('Repository URL is required.');
      return;
    }
    void doImport(url.trim(), name.trim() || undefined);
  };

  return (
    <Dialog open={open} onClose={onClose} title="Import from GitHub">
      <form onSubmit={submitManual} className="flex flex-col gap-2">
        <Input
          placeholder="https://github.com/owner/repo"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <Input
          placeholder="Project name (optional)"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        {error && <ErrorBox message={error} />}
        <div className="flex justify-end">
          <Button type="submit" variant="outline" disabled={busy}>
            {busy && !importingRepo ? <Spinner className="h-4 w-4" /> : 'Import'}
          </Button>
        </div>
      </form>

      <div className="my-4 flex items-center gap-3 text-xs text-faint">
        <div className="h-px flex-1 bg-border" />
        or pick a repository
        <div className="h-px flex-1 bg-border" />
      </div>

      {repos === null && !reposError && (
        <div className="flex justify-center py-6">
          <Spinner className="h-5 w-5" />
        </div>
      )}
      {reposError && (
        <div className="flex flex-col items-center gap-2 py-4 text-center">
          <p className="text-sm text-dim">{reposError}</p>
          <Link to="/settings" className="text-sm text-accent hover:underline" onClick={onClose}>
            Configure GitHub token in Settings
          </Link>
        </div>
      )}
      {repos !== null && repos.length === 0 && (
        <p className="py-4 text-center text-sm text-subtle">No repositories found.</p>
      )}
      {repos !== null && repos.length > 0 && (
        <div className="max-h-72 overflow-y-auto rounded-lg border border-border">
          {repos.map((r) => (
            <button
              key={r.fullName}
              type="button"
              disabled={busy}
              onClick={() => {
                setImportingRepo(r.fullName);
                void doImport(r.url, r.name);
              }}
              className="flex w-full items-center gap-2.5 border-b border-border/60 px-3 py-2.5 text-left transition-colors last:border-0 hover:bg-surface disabled:opacity-60"
            >
              <IconGitHub className="h-4 w-4 shrink-0 text-subtle" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-text">{r.fullName}</span>
                <span className="block text-xs text-faint">
                  {r.private ? 'Private' : 'Public'} · {timeAgo(r.updatedAt)}
                </span>
              </span>
              {importingRepo === r.fullName && <Spinner className="h-4 w-4 shrink-0" />}
            </button>
          ))}
        </div>
      )}
    </Dialog>
  );
}

export default function Projects() {
  const navigate = useNavigate();
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newOpen, setNewOpen] = useState(false);
  const [newEphemeral, setNewEphemeral] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [deleting, setDeleting] = useState<Project | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // Project IDs that currently have a chat turn running (the backend dashes
  // them under "generating" — polled so the dashboard stays live).
  // Sessions with a running turn — a project can hold several sessions and
  // only one of them generating, so the indicator belongs on the row.
  const [activeSessionIds, setActiveSessionIds] = useState<Set<string>>(new Set());
  // Each project's chat threads, listed under its header on the dashboard.
  const [sessionsByProject, setSessionsByProject] = useState<Record<string, ChatSession[]>>({});
  // The project whose archived sessions the three-dot menu opened.
  const [archivedFor, setArchivedFor] = useState<Project | null>(null);
  // The chat whose row's archive button was pressed. Archiving hides a thread
  // from the dashboard, so it asks first — and names the chat in the question,
  // because a mis-click on a long list otherwise archives something silently.
  const [archiving, setArchiving] = useState<{ projectId: string; session: ChatSession } | null>(
    null,
  );
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  // The whole project whose three-dot menu pressed "Archive project".
  // Archiving hides every session at once, so the dialog names the project
  // and says where to find it again.
  const [archivingProject, setArchivingProject] = useState<Project | null>(null);
  const [projArchiveBusy, setProjArchiveBusy] = useState(false);
  const [projArchiveError, setProjArchiveError] = useState<string | null>(null);
  // The dashboard's archived-projects view: opened from the header, it lists
  // whole projects (not just one project's archived sessions).
  const [archivedList, setArchivedList] = useState<
    { id: string; name: string; ephemeral: boolean; updatedAt: number }[] | null
  >(null);
  const [archivedOpen, setArchivedOpen] = useState(false);
  // A project ID while its ephemeral→permanent conversion is in flight, so
  // the row's flask button can show progress instead of double-firing.
  const [converting, setConverting] = useState<string | null>(null);

  const loadActive = useCallback(() => {
    api
      .activeProjects()
      .then((r) => setActiveSessionIds(new Set(r.sessions ?? [])))
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadActive();
    const t = window.setInterval(loadActive, 4000);
    return () => window.clearInterval(t);
  }, [loadActive]);

  // Sessions are fetched per project so the dashboard can list the threads
  // under each project header. A project whose sessions fail to load still
  // renders — it just shows no threads.
  const loadSessions = useCallback((list: Project[]) => {
    void Promise.all(
      list.map((p) =>
        api
          .listSessions(p.id)
          .then((res) => [p.id, res.sessions ?? []] as const)
          .catch(() => [p.id, [] as ChatSession[]] as const),
      ),
    ).then((pairs) => setSessionsByProject(Object.fromEntries(pairs)));
  }, []);

  const load = useCallback(() => {
    api
      .listProjects()
      .then((list) => {
        setProjects(list);
        loadSessions(list);
        setError(null);
      })
      .catch((e) => setError(errMsg(e)));
  }, [loadSessions]);

  // Re-reads one project's threads after an archive/restore/rename/delete from
  // the dashboard's archived-sessions dialog.
  const refreshProjectSessions = useCallback(async (projectId: string) => {
    try {
      const res = await api.listSessions(projectId);
      setSessionsByProject((prev) => ({ ...prev, [projectId]: res.sessions ?? [] }));
    } catch {
      // leave the stale list; the next full load refreshes it
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const logout = async () => {
    try {
      await api.logout();
    } catch {
      // even if it fails, send the user to login
    }
    window.location.href = '/login';
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await api.deleteProject(deleting.id);
      setProjects((prev) => (prev ? prev.filter((p) => p.id !== deleting.id) : prev));
      setDeleting(null);
    } catch (e) {
      setDeleteError(errMsg(e));
    } finally {
      setDeleteBusy(false);
    }
  };

  // Archiving is reversible — the thread moves to the project's archived list,
  // where the three-dot menu offers Restore — so the dialog says that rather
  // than warning like the delete one does.
  const confirmArchive = async () => {
    if (!archiving) return;
    setArchiveBusy(true);
    setArchiveError(null);
    try {
      await api.archiveSession(archiving.projectId, archiving.session.id);
      setArchiving(null);
      await refreshProjectSessions(archiving.projectId);
    } catch (e) {
      setArchiveError(errMsg(e));
    } finally {
      setArchiveBusy(false);
    }
  };

  // Same contract for a whole project: every session hides at once, nothing
  // is deleted, and the header's Archived button lists it again.
  const confirmArchiveProject = async () => {
    if (!archivingProject) return;
    setProjArchiveBusy(true);
    setProjArchiveError(null);
    try {
      await api.archiveProject(archivingProject.id);
      const pid = archivingProject.id;
      setArchivingProject(null);
      setProjects((prev) => (prev ? prev.filter((p) => p.id !== pid) : prev));
      setSessionsByProject((prev) => {
        const next = { ...prev };
        delete next[pid];
        return next;
      });
    } catch (e) {
      setProjArchiveError(errMsg(e));
    } finally {
      setProjArchiveBusy(false);
    }
  };

  // Opens the archived-projects view, fetching the list fresh each time so a
  // project archived from another device shows up here too.
  const openArchived = () => {
    setArchivedList(null);
    setArchivedOpen(true);
    api
      .archivedProjects()
      .then((r) => setArchivedList(r))
      .catch(() => setArchivedList([]));
  };

  const restoreProject = async (id: string) => {
    // The server also clears the ephemeral flag on restore (a scratch project
    // was archived for going idle; restoring it as-is would be re-swept), so
    // a full reload brings it back as a regular project.
    await api.unarchiveProject(id);
    setArchivedList((prev) => (prev ? prev.filter((p) => p.id !== id) : prev));
    load();
  };

  // Converts a scratch chat into a permanent project. The full reload moves
  // it out of the flat scratch list and into the grouped project cards.
  const makePermanent = async (projectId: string) => {
    if (converting) return;
    setConverting(projectId);
    setError(null);
    try {
      await api.updateProject(projectId, { ephemeral: false });
      await load();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setConverting(null);
    }
  };

  // A session is what you actually open, so the project's menu can start one
  // without a detour through the project page.
  const newSession = async (projectId: string) => {
    setError(null);
    try {
      const r = await api.createSession(projectId);
      markSessionUnused(projectId, r.session.id);
      navigate(`/project/${projectId}?session=${r.session.id}`);
    } catch (e) {
      setError(errMsg(e));
    }
  };

  // The dashboard sorts groups by their most recent session and each group's
  // sessions newest-first. A session's recency is its last completed turn,
  // falling back to when it was created; a group with no sessions falls back
  // to the project's own updatedAt.
  const sessionsFor = (p: Project) =>
    (sessionsByProject[p.id] ?? [])
      .filter((s) => !s.archived)
      .sort((a, b) => sessionRecency(b) - sessionRecency(a));
  const orderedProjects = useMemo(() => {
    const recency = (p: Project): number => {
      const list = (sessionsByProject[p.id] ?? []).filter((s) => !s.archived);
      const lastTurn = list.reduce((m, s) => Math.max(m, sessionRecency(s)), 0);
      // updatedAt is an ISO string; the session times are unix seconds.
      const touched = p.updatedAt ? Math.floor(new Date(p.updatedAt).getTime() / 1000) : 0;
      return lastTurn || touched || 0;
    };
    return [...(projects ?? [])].sort((a, b) => recency(b) - recency(a));
  }, [projects, sessionsByProject]);
  const ephemeralProjects = orderedProjects.filter((p) => p.ephemeral);
  const regularProjects = orderedProjects.filter((p) => !p.ephemeral);
  // Ephemeral chats render as one flat list — no per-project header or menu,
  // just the sessions, newest first.
  const ephemeralSessions = ephemeralProjects
    .flatMap((p) => sessionsFor(p).map((s) => ({ projectId: p.id, session: s })))
    .sort((a, b) => sessionRecency(b.session) - sessionRecency(a.session));

  return (
    <div className="v1-safe-top flex h-[max(var(--v1-app-height,0px),100dvh)] flex-col overflow-hidden">
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-3 md:h-12 md:px-5">
        <Link to="/" className="text-base font-semibold tracking-tight text-text">
          v1
        </Link>
        <div className="flex-1" />
        <Button variant="outline" onClick={() => setImportOpen(true)}>
          <IconGitHub className="h-4 w-4" />
          <span className="hidden sm:inline">Import</span>
        </Button>
        <Button variant="outline" onClick={openArchived}>
          <IconArchive className="h-4 w-4" />
          <span className="hidden sm:inline">Archived</span>
        </Button>
        <Button
          variant="outline"
          onClick={() => {
            setNewEphemeral(true);
            setNewOpen(true);
          }}
        >
          <IconFlask className="h-4 w-4" />
          <span className="hidden sm:inline">Ephemeral</span>
        </Button>
        <Button
          onClick={() => {
            setNewEphemeral(false);
            setNewOpen(true);
          }}
        >
          <IconPlus className="h-4 w-4" />
          <span className="hidden sm:inline">New project</span>
        </Button>
        <IconButton aria-label="Settings" onClick={() => navigate('/settings')}>
          <IconSettings className="h-5 w-5" />
        </IconButton>
        <IconButton aria-label="Sign out" onClick={() => void logout()}>
          <IconLogout className="h-5 w-5" />
        </IconButton>
      </header>

      <main className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
        {projects === null && !error && (
          <div className="flex justify-center py-16">
            <Spinner className="h-6 w-6" />
          </div>
        )}
        {error && (
          <div className="mx-auto max-w-md">
            <ErrorBox message={error} />
            <div className="mt-3 flex justify-center">
              <Button variant="outline" onClick={load}>
                Retry
              </Button>
            </div>
          </div>
        )}
        {projects !== null && projects.length === 0 && !error && (
          <div className="flex flex-col items-center gap-3 py-20 text-center">
            <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-primary text-xl font-bold text-primary-text">
              v1
            </div>
            <h2 className="text-lg font-semibold text-text">No projects yet</h2>
            <p className="max-w-xs text-sm text-subtle">
              Create a new project or import an existing repository from GitHub.
            </p>
            <div className="mt-2 flex gap-2">
              <Button onClick={() => setNewOpen(true)}>
                <IconPlus className="h-4 w-4" /> New project
              </Button>
              <Button variant="outline" onClick={() => setImportOpen(true)}>
                <IconGitHub className="h-4 w-4" /> Import
              </Button>
            </div>
          </div>
        )}
        {projects !== null && projects.length > 0 && (
          <div className="mx-auto flex max-w-4xl flex-col gap-3">
            {ephemeralSessions.length > 0 && (
              <section className="rounded-xl border border-border bg-surface">
                <ul className="overflow-hidden rounded-xl">
                  {ephemeralSessions.map(({ projectId, session }) => (
                    <SessionRow
                      key={session.id}
                      projectId={projectId}
                      session={session}
                      activeSessionIds={activeSessionIds}
                      onMakePermanent={
                        converting === projectId ? undefined : () => void makePermanent(projectId)
                      }
                      onArchive={(s) => {
                        setArchiveError(null);
                        setArchiving({ projectId, session: s });
                      }}
                    />
                  ))}
                </ul>
              </section>
            )}
            {regularProjects.length > 0 && (
              <div className="flex flex-col gap-3">
                {ephemeralSessions.length > 0 && (
                  <h2 className="px-1 text-xs font-semibold uppercase tracking-wide text-faint">
                    Projects
                  </h2>
                )}
                {regularProjects.map((p) => (
                  <ProjectCard
                    key={p.id}
                    project={p}
                    sessions={sessionsFor(p)}
                    activeSessionIds={activeSessionIds}
                    onNewSession={() => void newSession(p.id)}
                    onArchived={() => setArchivedFor(p)}
                    onArchiveProject={() => {
                      setProjArchiveError(null);
                      setArchivingProject(p);
                    }}
                    onDelete={() => {
                      setDeleteError(null);
                      setDeleting(p);
                    }}
                    onArchiveSession={(s) => {
                      setArchiveError(null);
                      setArchiving({ projectId: p.id, session: s });
                    }}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </main>

      <NewProjectDialog
        open={newOpen}
        onClose={() => setNewOpen(false)}
        initialEphemeral={newEphemeral}
      />
      <ImportDialog open={importOpen} onClose={() => setImportOpen(false)} />

      <SessionsModal
        open={archivedFor !== null}
        onClose={() => setArchivedFor(null)}
        sessions={archivedFor ? (sessionsByProject[archivedFor.id] ?? []) : []}
        activeId=""
        initialTab="archived"
        onSwitch={(id) => {
          if (archivedFor) navigate(`/project/${archivedFor.id}?session=${id}`);
        }}
        onNew={() => {
          if (!archivedFor) return;
          const pid = archivedFor.id;
          void api
            .createSession(pid)
            .then((r) => navigate(`/project/${pid}?session=${r.session.id}`))
            .catch(() => {});
        }}
        onRename={(id, name) => {
          if (!archivedFor) return;
          const pid = archivedFor.id;
          void api.renameSession(pid, id, name).then(() => refreshProjectSessions(pid));
        }}
        onArchive={(id) => {
          if (!archivedFor) return;
          const pid = archivedFor.id;
          void api.archiveSession(pid, id).then(() => refreshProjectSessions(pid));
        }}
        onUnarchive={(id) => {
          if (!archivedFor) return;
          const pid = archivedFor.id;
          void api.unarchiveSession(pid, id).then(() => refreshProjectSessions(pid));
        }}
        onDelete={(id) => {
          if (!archivedFor) return;
          const pid = archivedFor.id;
          void api.deleteSession(pid, id).then(() => refreshProjectSessions(pid));
        }}
        creating={false}
      />

      <Dialog open={deleting !== null} onClose={() => setDeleting(null)} title="Delete project">
        <p className="text-sm text-dim">
          Delete <span className="font-medium text-text">{deleting?.name}</span>? This
          removes the project and all its files. This cannot be undone.
        </p>
        {deleteError && <ErrorBox message={deleteError} className="mt-3" />}
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setDeleting(null)}>
            Cancel
          </Button>
          <Button variant="danger" onClick={() => void confirmDelete()} disabled={deleteBusy}>
            {deleteBusy ? <Spinner className="h-4 w-4" /> : 'Delete'}
          </Button>
        </div>
      </Dialog>

      <Dialog
        open={archiving !== null}
        onClose={() => {
          if (!archiveBusy) setArchiving(null);
        }}
        title="Archive chat"
      >
        <p className="text-sm text-dim">
          Archive <span className="font-medium text-text">{archiving?.session.name}</span>? It
          leaves the dashboard and moves to this project&apos;s archived chats, where you can
          restore it at any time.
        </p>
        {archiveError && <ErrorBox message={archiveError} className="mt-3" />}
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setArchiving(null)} disabled={archiveBusy}>
            Cancel
          </Button>
          <Button onClick={() => void confirmArchive()} disabled={archiveBusy}>
            {archiveBusy ? <Spinner className="h-4 w-4" /> : 'Archive'}
          </Button>
        </div>
      </Dialog>

      <Dialog
        open={archivingProject !== null}
        onClose={() => {
          if (!projArchiveBusy) setArchivingProject(null);
        }}
        title="Archive project"
      >
        <p className="text-sm text-dim">
          Archive <span className="font-medium text-text">{archivingProject?.name}</span>? Every
          session in the project leaves the dashboard at once and moves to the Archived list in
          the header, where you can restore it at any time. Nothing is deleted.
        </p>
        {projArchiveError && <ErrorBox message={projArchiveError} className="mt-3" />}
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setArchivingProject(null)} disabled={projArchiveBusy}>
            Cancel
          </Button>
          <Button onClick={() => void confirmArchiveProject()} disabled={projArchiveBusy}>
            {projArchiveBusy ? <Spinner className="h-4 w-4" /> : 'Archive'}
          </Button>
        </div>
      </Dialog>

      <Dialog
        open={archivedOpen}
        onClose={() => setArchivedOpen(false)}
        title="Archived projects"
      >
        {archivedList === null && (
          <div className="flex justify-center py-6">
            <Spinner className="h-5 w-5" />
          </div>
        )}
        {archivedList !== null && archivedList.length === 0 && (
          <p className="py-4 text-center text-sm text-subtle">No archived projects.</p>
        )}
        {archivedList !== null && archivedList.length > 0 && (
          <div className="max-h-72 overflow-y-auto overscroll-contain rounded-lg border border-border">
            {archivedList.map((p) => (
              <div
                key={p.id}
                className="flex items-center gap-2 border-b border-border/60 px-3 py-2.5 last:border-0"
              >
                <IconArchive className="h-4 w-4 shrink-0 text-faint" />
                <span className="min-w-0 flex-1 truncate text-sm text-text">{p.name}</span>
                <span className="shrink-0 text-xs text-faint">
                  {timeAgo(new Date(p.updatedAt * 1000).toISOString())}
                </span>
                <Button
                  variant="outline"
                  onClick={() => void restoreProject(p.id)}
                  className="shrink-0 px-2 py-1 text-xs"
                >
                  Restore
                </Button>
              </div>
            ))}
          </div>
        )}
        {archivedList !== null && archivedList.some((p) => p.ephemeral) && (
          <p className="mt-3 text-xs text-faint">
            Restoring a scratch project also makes it permanent, so the idle auto-archive
            doesn&apos;t sweep it again.
          </p>
        )}
      </Dialog>
    </div>
  );
}
