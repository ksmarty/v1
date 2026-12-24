import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import type { ProjectSkill } from '../types';
import { errMsg } from '../utils';
import { ErrorBox, Spinner } from './ui';
import { IconGlobe, IconGlobeOff } from './icons';

// Per-project skill toggles: installed skills with their effective state in
// this project. Toggling stores an override over the skill's global default.
export default function SkillsPane({ projectId }: { projectId: string }) {
  const [skills, setSkills] = useState<ProjectSkill[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);

  const load = () => {
    api
      .getProjectSkills(projectId)
      .then((r) => {
        setSkills(r.skills ?? []);
        setError(null);
      })
      .catch((e) => {
        setError(errMsg(e));
        setSkills((s) => s ?? []);
      });
  };

  useEffect(() => {
    setSkills(null);
    setError(null);
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  if (skills === null) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner className="h-5 w-5" />
      </div>
    );
  }

  const toggle = async (id: string, enabled: boolean) => {
    const prev = skills;
    const next = skills.map((s) => (s.id === id ? { ...s, enabled } : s));
    setSkills(next);
    setError(null);
    setSavingId(id);
    try {
      const toggles: Record<string, boolean> = {};
      for (const s of next) toggles[s.id] = s.enabled;
      const r = await api.saveProjectSkills(projectId, toggles);
      setSkills(r.skills ?? []);
    } catch (e) {
      setSkills(prev);
      setError(errMsg(e));
    } finally {
      setSavingId(null);
    }
  };

  const enabledCount = skills.filter((s) => s.enabled).length;

  return (
    <div className="fade-y h-full overflow-y-auto p-3 md:p-4">
      <div className="mx-auto flex max-w-2xl flex-col gap-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-medium text-text">Project skills</h2>
            <p className="mt-0.5 text-xs text-subtle">
              Enabled skills are listed to the agent and can be loaded with <code>use_skill</code>.
              Changes here only affect this project.
            </p>
          </div>
          <Link
            to="/settings?page=tools&section=skills"
            className="shrink-0 text-[11px] text-accent transition-opacity hover:opacity-80"
          >
            Manage
          </Link>
        </div>
        {error && <ErrorBox message={error} />}

        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-medium uppercase tracking-wide text-subtle">
            Installed · {enabledCount} enabled
          </h3>
        </div>
        {skills.length === 0 ? (
          <div className="rounded-lg border border-border bg-surface px-3 py-4 text-sm text-subtle">
            No skills installed yet.{' '}
            <Link to="/settings?page=tools&section=skills" className="text-accent hover:opacity-80">
              Install one in Settings
            </Link>
            .
          </div>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {skills.map((s) => (
              <SkillRow
                key={s.id}
                skill={s}
                disabled={savingId === s.id}
                onToggle={(on) => void toggle(s.id, on)}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function SkillRow({
  skill: s,
  disabled,
  onToggle,
}: {
  skill: ProjectSkill;
  disabled: boolean;
  onToggle: (on: boolean) => void;
}) {
  const overridden = s.enabled !== s.globalEnabled;
  return (
    <li className="flex items-center gap-3 rounded-lg border border-border bg-surface px-3 py-2">
      <span
        className={`flex h-4 w-4 shrink-0 items-center justify-center ${s.globalEnabled ? 'text-accent' : 'text-dim'}`}
        title={s.globalEnabled ? 'Enabled globally' : 'Disabled globally'}
      >
        {s.globalEnabled ? <IconGlobe className="h-4 w-4" /> : <IconGlobeOff className="h-4 w-4" />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-text">{s.name}</span>
          {s.builtin && (
            <span className="shrink-0 rounded-full bg-border px-2 py-0.5 text-[10px] font-medium text-subtle">
              builtin
            </span>
          )}
          {overridden && (
            <span className="shrink-0 rounded-full bg-accent/15 px-2 py-0.5 text-[10px] font-medium text-accent">
              project override
            </span>
          )}
        </div>
        {s.description && <p className="truncate text-xs text-subtle">{s.description}</p>}
      </div>
      <label
        className="flex shrink-0 cursor-pointer items-center gap-2 text-xs text-subtle"
        title={s.enabled ? 'Disable in this project' : 'Enable in this project'}
      >
        <span>{s.enabled ? 'Enabled' : 'Off'}</span>
        <input
          type="checkbox"
          checked={s.enabled}
          disabled={disabled}
          onChange={(e) => onToggle(e.target.checked)}
          className="h-4 w-4 accent-[var(--v1-accent)]"
        />
      </label>
    </li>
  );
}
