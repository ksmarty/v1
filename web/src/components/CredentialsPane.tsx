import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import type { ProjectCredential } from '../types';
import { errMsg } from '../utils';
import { ErrorBox, Spinner } from './ui';
import { IconKey } from './icons';

// Per-project toggles for the global credential store. Only names, env vars and
// enabled state reach this pane — secret values never leave Settings.
export default function CredentialsPane({ projectId }: { projectId: string }) {
  const [credentials, setCredentials] = useState<ProjectCredential[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);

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

  const toggle = async (id: string, enabled: boolean) => {
    if (!credentials) return;
    const prev = credentials;
    const next = credentials.map((c) => (c.id === id ? { ...c, enabled } : c));
    setCredentials(next);
    setError(null);
    setSavingId(id);
    try {
      const toggles: Record<string, boolean> = {};
      for (const c of next) toggles[c.id] = c.enabled;
      const r = await api.saveProjectCredentials(projectId, toggles);
      setCredentials(r.credentials ?? []);
    } catch (e) {
      setCredentials(prev);
      setError(errMsg(e));
    } finally {
      setSavingId(null);
    }
  };

  if (credentials === null) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner className="h-5 w-5" />
      </div>
    );
  }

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
        {credentials.length === 0 ? (
          <div className="rounded-lg border border-border bg-surface px-3 py-4 text-sm text-subtle">
            No credentials configured yet.{' '}
            <Link to="/settings?page=credentials" className="text-accent hover:opacity-80">
              Add one in Settings
            </Link>
            .
          </div>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {credentials.map((c) => (
              <li
                key={c.id}
                className="flex items-center gap-3 rounded-lg border border-border bg-surface px-3 py-2"
              >
                <IconKey className="h-4 w-4 shrink-0 text-dim" />
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-sm font-medium text-text">{c.name}</span>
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
                <label
                  className="flex shrink-0 cursor-pointer items-center gap-2 text-xs text-subtle"
                  title={c.enabled ? 'Disable in this project' : 'Enable in this project'}
                >
                  <span>{c.enabled ? 'Enabled' : 'Off'}</span>
                  <input
                    type="checkbox"
                    checked={c.enabled}
                    disabled={savingId === c.id}
                    onChange={(e) => void toggle(c.id, e.target.checked)}
                    className="h-4 w-4 accent-[var(--v1-accent)]"
                  />
                </label>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
