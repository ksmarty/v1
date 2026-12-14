import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import type { GitHubContainerImage, GitHubRelease, GitHubWorkflowRun } from '../types';
import { errMsg } from '../utils';
import { Button, ErrorBox, Spinner } from './ui';
import { IconExternalLink, IconGitHub, IconRefresh } from './icons';

// One entry per owner/name, kept for the life of the page. The pane is
// remounted every time you switch back to this tab, and re-querying GitHub and
// GHCR for data you were just looking at is the slow part — the Refresh button
// and a fresh repo query both bypass this and hit the network.
const repoCache = new Map<
  string,
  {
    workflows: GitHubWorkflowRun[];
    images: GitHubContainerImage[];
    releases: GitHubRelease[];
    totalTags: number;
    error: string | null;
  }
>();

// GitHub Actions runs, releases and published container-image repos for the
// project's GitHub repository (private repos need a token configured in
// Settings). The repository is set in Project settings and pushed in here as
// `repoUrl`.
//
// GitHub's API has no native link from a release to a published container
// package, but ghcr tags mirror release tags (v1.2.3), so when a repo has both
// releases and images the image is listed as an artifact of the release whose
// tag it matches instead of as its own section.
const releaseTagKey = (tag: string) => tag.trim().replace(/^v/i, '').toLowerCase();
export default function GitHubPane({ repoUrl }: { repoUrl?: string }) {
  const repo = useMemo(() => {
    const s = (repoUrl ?? '').trim();
    const m = s.match(/github\.com[:\/]([^\/]+\/[^\/]+)/) ?? s.match(/^([^\/\s]+\/[^\/\s]+)$/);
    if (!m) return '';
    return m[1].replace(/\.git$/, '');
  }, [repoUrl]);
  const owner = repo.split('/')[0] ?? '';

  const [workflows, setWorkflows] = useState<GitHubWorkflowRun[] | null>(null);
  const [images, setImages] = useState<GitHubContainerImage[] | null>(null);
  const [releases, setReleases] = useState<GitHubRelease[] | null>(null);
  const [totalTags, setTotalTags] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const autoLoaded = useRef('');

  useEffect(() => {
    if (!repo) {
      setWorkflows(null);
      setImages(null);
      setReleases(null);
      setTotalTags(0);
      setError(null);
      return;
    }
    if (autoLoaded.current === repo) return;
    autoLoaded.current = repo;
    // Reopening the tab for the same repo shows what we already have
    // instead of loading it again.
    const hit = repoCache.get(repo);
    if (hit) {
      setWorkflows(hit.workflows);
      setImages(hit.images);
      setReleases(hit.releases);
      setTotalTags(hit.totalTags);
      setError(hit.error);
    } else {
      void loadRepo(repo);
    }
  }, [repo]);

  const loadRepo = async (target: string) => {
    if (!target) {
      setError('Set the repository in Project settings.');
      return;
    }
    setLoading(true);
    setError(null);
    setWorkflows(null);
    setImages(null);
    setReleases(null);
    setTotalTags(0);
    try {
      const [w, im, rel] = await Promise.allSettled([
        api.githubWorkflows(target),
        api.githubImages(target),
        api.githubReleases(target),
      ]);
      const wf = w.status === 'fulfilled' ? w.value.workflows : [];
      const imgs = im.status === 'fulfilled' ? im.value.images : [];
      const rels = rel.status === 'fulfilled' ? rel.value.releases : [];
      const tagTotal = im.status === 'fulfilled' ? (im.value.totalTags ?? 0) : 0;
      const e1 = w.status === 'rejected' ? errMsg(w.reason) : null;
      const e2 = im.status === 'rejected' ? errMsg(im.reason) : null;
      const e3 = rel.status === 'rejected' ? errMsg(rel.reason) : null;
      const merged = [e1, e2, e3].filter(Boolean).join(' · ') || null;
      setWorkflows(wf);
      setImages(imgs);
      setReleases(rels);
      setTotalTags(tagTotal);
      if (merged) setError(merged);
      repoCache.set(target, {
        workflows: wf,
        images: imgs,
        releases: rels,
        totalTags: tagTotal,
        error: merged,
      });
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setLoading(false);
    }
  };

  const badge = (s: string, c: string | null, url?: string) => {
    let color = 'bg-accent/15 text-accent';
    let label = s;
    if (s === 'completed') {
      color = c === 'success' ? 'bg-emerald-500/15 text-emerald-300' : 'bg-red-500/15 text-red-300';
      label = c === 'success' ? 'success' : 'failed';
    } else if (s === 'in_progress') {
      color = 'bg-amber-500/15 text-amber-300';
      label = 'running';
    }
    const cls = `shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${color}`;
    if (url) {
      return (
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          title="View run"
          className={`${cls} transition-opacity hover:opacity-80`}
        >
          {label}
        </a>
      );
    }
    return <span className={cls}>{label}</span>;
  };

  const repoHref = repo.includes('/') ? `https://github.com/${repo}` : '';

  // release-tag key → the image + tag that carries it
  const imageByRelease = useMemo(() => {
    const m = new Map<string, { img: GitHubContainerImage; tag: string }>();
    for (const img of images ?? []) {
      for (const tag of img.tags ?? []) {
        const key = releaseTagKey(tag);
        if (key && !m.has(key)) m.set(key, { img, tag });
      }
    }
    return m;
  }, [images]);
  const imagesInReleases = Boolean(
    images?.length &&
      releases?.some((rel) => rel.tagName && imageByRelease.has(releaseTagKey(rel.tagName))),
  );

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto v1-no-scrollbar">
      <div className="flex items-center justify-between gap-2 border-b border-border p-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <IconGitHub className="h-4 w-4 shrink-0 text-dim" />
            <span className="truncate font-mono text-sm text-text">
              {repo || 'No repository set'}
            </span>
          </div>
          {!repo && (
            <p className="mt-1 text-xs text-subtle">
              Set a GitHub repository in Project settings to see its actions,
              releases and container images here.
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {repo && (
            <Button
              variant="outline"
              onClick={() => void loadRepo(repo)}
              disabled={loading}
              title="Refresh"
              aria-label="Refresh"
            >
              {loading ? <Spinner /> : <IconRefresh className="h-4 w-4" />}
            </Button>
          )}
          {repoHref && (
            <a
              href={repoHref}
              target="_blank"
              rel="noreferrer"
              title="Open on GitHub"
              aria-label="Open repository on GitHub"
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-border-strong text-dim transition-colors hover:bg-border hover:text-text"
            >
              <IconExternalLink className="h-4 w-4" />
            </a>
          )}
        </div>
      </div>

      {error && <div className="p-3"><ErrorBox message={error} /></div>}

      {images !== null && images.length > 0 && !imagesInReleases && (
        <div className="p-3">
          <h3 className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-dim">
            <IconGitHub className="h-3.5 w-3.5" /> Container images · <span className="font-mono">{owner || '—'}</span>
          </h3>
          <ul className="space-y-1.5">
            {images.map((img) => (
              <li key={img.full} className="rounded-md border border-border bg-surface/50 p-2 text-sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-text">{img.full}</span>
                  <span className="shrink-0 rounded-full bg-accent/15 px-2 py-0.5 text-[10px] font-medium text-accent">
                    {img.visibility}
                  </span>
                </div>
                {(img.tags?.length ?? 0) > 0 && (
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {img.tags!.map((t) => (
                      <code
                        key={t}
                        className="rounded bg-border/60 px-1.5 py-0.5 font-mono text-[10px] text-dim"
                      >
                        {t}
                      </code>
                    ))}
                  </div>
                )}
                {(img.tags?.length ?? 0) > 0 && totalTags > (img.tags?.length ?? 0) && (
                  <p className="mt-1 text-[10px] text-subtle">
                    newest {img.tags!.length} of {totalTags} tags
                  </p>
                )}
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-dim">
                  {img.url && (
                    <a href={img.url} target="_blank" rel="noreferrer" className="text-accent hover:underline">
                      open
                    </a>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {releases !== null && releases.length > 0 && (
        <div
          className={
            images !== null && images.length > 0 && !imagesInReleases ? 'p-3 pt-0' : 'p-3'
          }
        >
          <h3 className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-dim">
            <IconGitHub className="h-3.5 w-3.5" /> Releases
          </h3>
          <ul className="space-y-1.5">
            {releases.slice(0, 10).map((rel) => {
              const artifact = rel.tagName ? imageByRelease.get(releaseTagKey(rel.tagName)) : undefined;
              const artifactHref = artifact?.img.url || '';
              return (
              <li key={rel.id} className="rounded-md border border-border bg-surface/50 p-2 text-sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium text-text">
                    {rel.name || rel.tagName}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    {rel.prerelease && (
                      <span className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-300">
                        pre-release
                      </span>
                    )}
                    {rel.htmlUrl && (
                      <a
                        href={rel.htmlUrl}
                        target="_blank"
                        rel="noreferrer"
                        title="View release"
                        aria-label="View release"
                        className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-border text-dim transition-colors hover:bg-border hover:text-text"
                      >
                        <IconExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-dim">
                  {rel.tagName && <span className="font-mono">{rel.tagName}</span>}
                  {(rel.publishedAt || rel.createdAt) && (
                    <span>{new Date(rel.publishedAt || rel.createdAt).toLocaleString()}</span>
                  )}
                </div>
                {artifact && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-dim">
                    <span className="text-subtle">image artifact</span>
                    {artifactHref ? (
                      <a
                        href={artifactHref}
                        target="_blank"
                        rel="noreferrer"
                        title="Open container image"
                        className="inline-flex items-center gap-1 rounded bg-border/60 px-1.5 py-0.5 font-mono text-text transition-colors hover:bg-border"
                      >
                        {artifact.img.full}:{artifact.tag}
                        <IconExternalLink className="h-2.5 w-2.5" />
                      </a>
                    ) : (
                      <code className="rounded bg-border/60 px-1.5 py-0.5 font-mono text-text">
                        {artifact.img.full}:{artifact.tag}
                      </code>
                    )}
                  </div>
                )}
              </li>
              );
            })}
          </ul>
        </div>
      )}

      <div className="p-3 pt-0">
        <h3 className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-dim">
          <IconRefresh className="h-3.5 w-3.5" /> GitHub Actions
        </h3>
        {workflows === null ? (
          <p className="text-sm text-subtle">
            {repo ? 'No repo loaded yet.' : 'Set a repository in Project settings.'}
          </p>
        ) : workflows.length === 0 ? (
          <p className="text-sm text-subtle">No workflow runs found.</p>
        ) : (
          <ul className="space-y-1.5">
            {workflows.slice(0, 10).map((w) => (
              <li
                key={w.id}
                className="rounded-md border border-border bg-surface/50 p-2 text-sm"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium text-text">
                    {w.display_title || w.name || `run #${w.id}`}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    {badge(w.status, w.conclusion, w.html_url)}
                    {w.html_url && (
                      <a
                        href={w.html_url}
                        target="_blank"
                        rel="noreferrer"
                        title="View run"
                        aria-label="View run"
                        className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-border text-dim transition-colors hover:bg-border hover:text-text"
                      >
                        <IconExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-dim">
                  <span className="font-mono">{w.head_branch || '—'}</span>
                  <span className="font-mono">{w.event}</span>
                  <span>{new Date(w.created_at).toLocaleString()}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
