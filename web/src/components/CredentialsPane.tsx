import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import type { ProjectCredential, ProjectCredentialInput } from '../types';
import { errMsg } from '../utils';
import { Button, Dialog, ErrorBox, Field, Input, Spinner } from './ui';
import { IconKey, IconPlus, IconTrash } from './icons';

// Per-project credential controls: toggles for the global store plus secrets
// created only for this project. Values only travel into the proxy/agent env;
// project metadata responses never carry them back.
export default function CredentialsPane({ projectId }: { projectId: string }) {
  const [credentials, setCredentials] = useState<ProjectCredential[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [draftValue, setDraftValue] = useState('');

  const load = () => {
    api
      .getProjectCredentials(projectId)
      .then((r) => {
        setCredentials(r.credentials ?? []);
        setError(null);
      })
      .catch((e) => {
        setError(errMsg(e));
        setCredentials((c) => c ?? []);
      });
  };

  useEffect(() => {
    setCredentials(null);
    setError(null);
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  if (credentials === null) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner className="h-5 w-5" />
      </div>
    );
  }

  const globals = credentials.filter((c) => !c.project);
  const projectCreds = credentials.filter((c) => c.project);

  const toggleGlobal = async (id: string, enabled: boolean) => {
    const prev = credentials;
    const next = credentials.map((c) => (c.id === id ? { ...c, enabled } : c));
    setCredentials(next);
    setError(null);
    setSavingId(id);
    try {
      const toggles: Record<string, boolean> = {};
      for (const c of next) if (!c.project) toggles[c.id] = c.enabled;
      const r = await api.saveProjectCredentials(projectId, { toggles });
      setCredentials(r.credentials ?? []);
    } catch (e) {
      setCredentials(prev);
      setError(errMsg(e));
    } finally {
      setSavingId(null);
    }
  };

  const sendProjectList = async (list: ProjectCredential[]) => {
    const payload: ProjectCredentialInput[] = list.map((c) => ({
      id: c.id,
      name: c.name,
      env: c.env,
      disabled: !c.enabled,
    }));
    const r = await api.saveProjectCredentials(projectId, { credentials: payload });
    setCredentials(r.credentials ?? []);
  };

  const toggleProject = async (id: string, enabled: boolean) => {
    const prev = credentials;
    const next = credentials.map((c) => (c.id === id ? { ...c, enabled } : c));
    setCredentials(next);
    setError(null);
    setSavingId(id);
    try {
      await sendProjectList(next.filter((c) => c.project));
    } catch (e) {
      setCredentials(prev);
      setError(errMsg(e));
    } finally {
      setSavingId(null);
    }
  };

  const removeProject = async (id: string) => {
    const prev = credentials;
    const next = credentials.filter((c) => c.id !== id);
    setCredentials(next);
    setError(null);
    setSavingId(id);
    try {
      await sendProjectList(next.filter((c) => c.project));
    } catch (e) {
      setCredentials(prev);
      setError(errMsg(e));
    } finally {
      setSavingId(null);
    }
  };

  const openAdd = () => {
    setDraftName('');
    setDraftValue('');
    setError(null);
    setAdding(true);
  };

  const saveNew = async (e: FormEvent) => {
    e.preventDefault();
    if (!draftName.trim() || !draftValue.trim()) return;
    setSavingId('new');
    setError(null);
    try {
      const existing: ProjectCredentialInput[] = projectCreds.map((c) => ({
        id: c.id,
        name: c.name,
        env: c.env,
        disabled: !c.enabled,
      }));
      const r = await api.saveProjectCredentials(projectId, {
        credentials: [
          ...existing,
          { name: draftName.trim(), value: draftValue, env: '' },
        ],
      });
      setCredentials(r.credentials ?? []);
      setAdding(false);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setSavingId(null);
    }
  };

  return (
    <div className="fade-y h-full overflow-y-auto p-3 md:p-4">
      <div className="mx-auto flex max-w-2xl flex-col gap-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-medium text-text">Project credentials</h2>
            <p className="mt-0.5 text-xs text-subtle">
              Credentials enabled here are injected into agent commands as environment variables.
              Values never reach the model.
            </p>
          </div>
          <Link
            to="/settings?page=credentials"
            className="shrink-0 text-[11px] text-accent transition-opacity hover:opacity-80"
          >
            Manage
          </Link>
        </div>
        {error && <ErrorBox message={error} />}

        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-medium uppercase tracking-wide text-subtle">Global</h3>
          <Button type="button" variant="outline" onClick={openAdd} className="min-h-[32px] px-2.5 text-xs">
            <IconPlus className="h-3.5 w-3.5" /> Add project credential
          </Button>
        </div>
        {globals.length === 0 ? (
          <div className="rounded-lg border border-border bg-surface px-3 py-4 text-sm text-subtle">
            No global credentials enabled yet.{' '}
            <Link to="/settings?page=credentials" className="text-accent hover:opacity-80">
              Add one in Settings
            </Link>
            .
          </div>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {globals.map((c) => (
              <CredentialRow
                key={c.id}
                credential={c}
                disabled={savingId === c.id}
                onToggle={(on) => void toggleGlobal(c.id, on)}
              />
            ))}
          </ul>
        )}

        {projectCreds.length > 0 && (
          <>
            <h3 className="mt-2 text-xs font-medium uppercase tracking-wide text-subtle">
              Only this project
            </h3>
            <ul className="flex flex-col gap-1.5">
              {projectCreds.map((c) => (
                <CredentialRow
                  key={c.id}
                  credential={c}
                  disabled={savingId === c.id}
                  onToggle={(on) => void toggleProject(c.id, on)}
                  onDelete={() => void removeProject(c.id)}
                />
              ))}
            </ul>
          </>
        )}
      </div>

      <Dialog open={adding} onClose={() => setAdding(false)} title="New project credential" wide>
        <form onSubmit={(e) => void saveNew(e)} className="flex flex-col gap-3">
          <Field label="Name">
            <Input
              value={draftName}
              onChange={(e) => setDraftName(e.target.value)}
              placeholder="e.g. Stripe test key"
              autoComplete="off"
            />
          </Field>
          <Field label="Secret value">
            <Input
              type="password"
              value={draftValue}
              onChange={(e) => setDraftValue(e.target.value)}
              placeholder="Paste the secret"
              autoComplete="new-password"
              data-1p-ignore
              data-lpignore="true"
            />
          </Field>
          <p className="text-[11px] text-faint">
            The variable name is derived from the credential name. This secret is available only
            in this project.
          </p>
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setAdding(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={savingId === 'new' || !draftName.trim() || !draftValue.trim()}
            >
              {savingId === 'new' ? 'Saving…' : 'Add credential'}
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}

function CredentialRow({
  credential: c,
  disabled,
  onToggle,
  onDelete,
}: {
  credential: ProjectCredential;
  disabled: boolean;
  onToggle: (on: boolean) => void;
  onDelete?: () => void;
}) {
  return (
    <li className="flex items-center gap-3 rounded-lg border border-border bg-surface px-3 py-2">
      <IconKey className="h-4 w-4 shrink-0 text-dim" />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium text-text">{c.name}</span>
          {c.project && (
            <span className="shrink-0 rounded-full bg-accent/15 px-2 py-0.5 text-[10px] font-medium text-accent">
              project
            </span>
          )}
          {c.autoEnabled && (
            <span className="shrink-0 rounded-full bg-accent/15 px-2 py-0.5 text-[10px] font-medium text-accent">
              auto
            </span>
          )}
        </div>
        <p className="truncate text-xs text-subtle">
          <code>{c.env}</code>
        </p>
      </div>
      {onDelete && (
        <button
          type="button"
          onClick={onDelete}
          disabled={disabled}
          title="Delete project credential"
          aria-label="Delete project credential"
          className="shrink-0 rounded-md p-1.5 text-dim transition-colors hover:bg-border hover:text-text disabled:opacity-40"
        >
          <IconTrash className="h-3.5 w-3.5" />
        </button>
      )}
      <label
        className="flex shrink-0 cursor-pointer items-center gap-2 text-xs text-subtle"
        title={c.enabled ? 'Disable in this project' : 'Enable in this project'}
      >
        <span>{c.enabled ? 'Enabled' : 'Off'}</span>
        <input
          type="checkbox"
          checked={c.enabled}
          disabled={disabled}
          onChange={(e) => onToggle(e.target.checked)}
          className="h-4 w-4 accent-[var(--v1-accent)]"
        />
      </label>
    </li>
  );
}
