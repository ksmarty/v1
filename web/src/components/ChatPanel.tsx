import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { Project as ProjectType } from '../types';
import { getChatTabLayout, type ChatTab } from '../utils';
import { subscribeAppearance } from '../appearance';
import ChatPane from './ChatPane';
import FilesPane from './FilesPane';
import TerminalPane from './TerminalPane';
import GitPane from './GitPane';
import MemoriesPane from './MemoriesPane';
import GitHubPane from './GitHubPane';
import ProjectPane from './ProjectPane';
import CredentialsPane from './CredentialsPane';
import SkillsPane from './SkillsPane';
import VercelMenu from './VercelMenu';
import type { Memory } from '../types';
import {
  IconArrowLeft,
  IconBrain,
  IconChat,
  IconChevronLeft,
  IconFolder,
  IconGitBranch,
  IconGitHub,
  IconKey,
  IconBookmark,
  IconLayers,
  IconSettings,
  IconTerminal,
} from './icons';

const iconLinkClass =
  'inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-dim transition-colors hover:bg-border hover:text-text md:h-9 md:w-9';

const TABS: { id: ChatTab; label: string; icon: ReactNode }[] = [
  { id: 'chat', label: 'Chat', icon: <IconChat className="h-4 w-4" /> },
  { id: 'files', label: 'Files', icon: <IconFolder className="h-4 w-4" /> },
  { id: 'terminal', label: 'Terminal', icon: <IconTerminal className="h-4 w-4" /> },
  { id: 'git', label: 'Git', icon: <IconGitBranch className="h-4 w-4" /> },
  { id: 'credentials', label: 'Credentials', icon: <IconKey className="h-4 w-4" /> },
  { id: 'skills', label: 'Skills & MCP', icon: <IconBookmark className="h-4 w-4" /> },
  { id: 'memories', label: 'Memories', icon: <IconBrain className="h-4 w-4" /> },
  { id: 'github', label: 'GitHub', icon: <IconGitHub className="h-4 w-4" /> },
  { id: 'project', label: 'Project', icon: <IconSettings className="h-4 w-4" /> },
];

export default function ChatPanel({
  projectId,
  project,
  llmReady,
  showCollapse,
  onCollapse,
  onPreviewRestart,
  onProjectChange,
  onProjectRename,
  initialPrompt,
  initialProviderId,
  initialModel,
  initialThinking,
  chatResetSignal,
}: {
  projectId: string;
  project: ProjectType | null;
  /** null while the LLM configuration is still loading. */
  llmReady: boolean | null;
  showCollapse: boolean;
  onCollapse: () => void;
  onPreviewRestart: () => void;
  onProjectChange: (p: ProjectType) => void;
  /** The agent renamed the project (set_project_name). */
  onProjectRename?: (name: string) => void;
  /** Description from the New project dialog — auto-sent as the first message. */
  initialPrompt?: string;
  /** Optional model selection from the New project dialog. */
  initialProviderId?: string;
  initialModel?: string;
  initialThinking?: string;
  /** Changes when the bottom-nav Chat button is pressed — resets the subtab. */
  chatResetSignal?: number;
}) {
  const [tabLayout, setTabLayout] = useState(() => getChatTabLayout());
  // The tab bar is account-scoped: the mirror answers the first render, then the
  // owner's arrangement lands from the server and this re-reads it.
  useEffect(() => subscribeAppearance(() => setTabLayout(getChatTabLayout())), []);
  // The project title opens the session switcher.
  const [sessionsOpen, setSessionsOpen] = useState(false);
  // Active session name, reported up from ChatPane — shown as a subtitle under
  // the project name; clicking it opens the switcher.
  const [sessionName, setSessionName] = useState('');
  // A project that is not a GitHub repo has nothing for the GitHub tab to show
  // — it could only ever ask which repo to point at. Hide it unless the project
  // overrides the guess (Project → GitHub tab). A project that has not loaded
  // yet (null) keeps the tab: popping it in a moment later is worse than
  // showing it briefly.
  const showGitHubTab =
    project === null ||
    project.githubTab === 'on' ||
    (project.githubTab !== 'off' && /github\.com[:/][^/]+\/[^/]+/.test(project.repoUrl));
  // Tabs in the user's chosen order, minus the ones they excluded.
  const tabs = TABS.filter(
    (t) => !tabLayout.hidden.includes(t.id) && (t.id !== 'github' || showGitHubTab),
  ).sort((a, b) => tabLayout.order.indexOf(a.id) - tabLayout.order.indexOf(b.id));
  const initialTab = tabLayout.order[0] ?? 'chat';
  const [tab, setTab] = useState<ChatTab>(initialTab);
  // Live memory list pushed up from the chat stream when the agent uses the
  // remember/forget tools — forwarded to the Memories tab.
  const [liveMemories, setLiveMemories] = useState<Memory[] | null>(null);
  const [visited, setVisited] = useState<ReadonlySet<ChatTab>>(
    () => new Set<ChatTab>([initialTab]),
  );

  useEffect(() => {
    setVisited((prev) => {
      if (prev.has(tab)) return prev;
      const next = new Set(prev);
      next.add(tab);
      return next;
    });
  }, [tab]);

  // A tab can disappear underneath the view — the GitHub tab once the project
  // loads and turns out not to be a GitHub repo. Never stay on a tab with no
  // button, or there is no way back to anything else. Runs after every render;
  // the check is trivial and it only sets state when it has to.
  useEffect(() => {
    if (tabs.some((t) => t.id === tab)) return;
    setTab(tabs[0]?.id ?? 'chat');
  });

  // The mobile bottom nav's Chat button returns the subtab to chat (or the
  // first visible tab when chat is hidden in the layout settings).
  useEffect(() => {
    if (chatResetSignal === undefined || chatResetSignal === 0) return;
    const target = tabs.some((t) => t.id === 'chat') ? 'chat' : (tabs[0]?.id ?? 'chat');
    setTab((cur) => (cur === target ? cur : target));
  }, [chatResetSignal]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-0.5 border-b border-border px-1.5 md:h-12 md:gap-1 md:px-2">
        <Link to="/" aria-label="Back to projects" className={iconLinkClass}>
          <IconArrowLeft className="h-5 w-5" />
        </Link>
        <div className="min-w-0 flex-1 px-1">
          {project ? (
            <button
              type="button"
              onClick={() => setSessionsOpen(true)}
              title="Switch session"
              className="flex w-full min-w-0 flex-col items-stretch pb-0.5 text-left md:flex-row md:items-center md:gap-2 md:pb-0"
            >
              <span className="flex min-w-0 items-center gap-1">
                <span className="truncate text-sm font-medium text-text">{project.name}</span>
              </span>
              {/* Session subtitle — separated from the project title by a
                  divider; clicking it (or the title) opens the switcher.
                  Mobile: horizontal divider, dark like the tab bar border,
                  tucked close under the title. Desktop: vertical divider
                  with name and session side-by-side. */}
              <span className="mt-1 block w-full border-t border-border md:hidden" aria-hidden="true" />
              <span className="hidden h-4 w-px shrink-0 bg-border md:block" aria-hidden="true" />
              <span className="mt-1 flex min-w-0 items-center gap-1.5 px-0.5 text-[11px] font-medium text-accent md:mt-0 md:px-0">
                <IconLayers className="h-3 w-3 shrink-0" />
                <span className="truncate">{sessionName || 'Session'}</span>
              </span>
            </button>
          ) : (
            <span className="block h-4 w-32 animate-pulse rounded bg-border" />
          )}
        </div>
        {project?.vercelEnabled && (
          <VercelMenu projectId={projectId} projectName={project?.name ?? ''} />
        )}
        <Link
          to="/settings"
          state={{ from: `/project/${projectId}${window.location.search}` }}
          aria-label="Settings"
          className={iconLinkClass}
        >
          <IconSettings className="h-5 w-5" />
        </Link>
        {showCollapse && (
          <button
            type="button"
            onClick={onCollapse}
            aria-label="Collapse chat"
            title="Collapse chat"
            className={iconLinkClass}
          >
            <IconChevronLeft className="h-5 w-5" />
          </button>
        )}
      </header>

      <div className="fade-x v1-no-scrollbar flex h-10 shrink-0 items-center gap-0.5 overflow-x-auto overflow-y-hidden border-b border-border px-2">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id)}
            className={`-mb-px flex h-10 shrink-0 items-center gap-1.5 border-b-2 px-3 text-sm transition-colors ${
              tab === t.id
                ? 'border-accent text-text'
                : 'border-transparent text-subtle hover:text-text'
            }`}
          >
            {t.icon}
            {t.label}
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1">
        {/* Chat stays mounted even when hidden so in-flight streaming continues. */}
        <div className={tab === 'chat' ? 'h-full min-h-0' : 'hidden'}>
          <ChatPane
            projectId={projectId}
            projectName={project?.name ?? ''}
            onPreviewRestart={onPreviewRestart}
            onMemories={setLiveMemories}
            onProjectRename={onProjectRename}
            onSessionName={setSessionName}
            llmReady={llmReady}
            sessionsOpen={sessionsOpen}
            onSessionsOpenChange={setSessionsOpen}
            initialPrompt={initialPrompt}
            initialProviderId={initialProviderId}
            initialModel={initialModel}
            initialThinking={initialThinking}
          />
        </div>
        {visited.has('files') && (
          <div className={tab === 'files' ? 'h-full min-h-0' : 'hidden'}>
            <FilesPane projectId={projectId} />
          </div>
        )}
        {visited.has('terminal') && (
          <div className={tab === 'terminal' ? 'h-full min-h-0' : 'hidden'}>
            <TerminalPane projectId={projectId} active={tab === 'terminal'} />
          </div>
        )}
        {visited.has('git') && (
          <div className={tab === 'git' ? 'h-full min-h-0' : 'hidden'}>
            <GitPane
              projectId={projectId}
              projectName={project?.name ?? ''}
              repoUrl={project?.repoUrl ?? ''}
              onPreviewRestart={onPreviewRestart}
              onProjectChange={onProjectChange}
            />
          </div>
        )}
        {visited.has('credentials') && (
          <div className={tab === 'credentials' ? 'h-full min-h-0' : 'hidden'}>
            <CredentialsPane projectId={projectId} />
          </div>
        )}
        {visited.has('skills') && (
          <div className={tab === 'skills' ? 'h-full min-h-0' : 'hidden'}>
            <SkillsPane projectId={projectId} />
          </div>
        )}
        {visited.has('memories') && (
          <div className={tab === 'memories' ? 'h-full min-h-0' : 'hidden'}>
            <MemoriesPane projectId={projectId} live={liveMemories} />
          </div>
        )}
        {visited.has('github') && (
          <div className={tab === 'github' ? 'h-full min-h-0' : 'hidden'}>
            <GitHubPane repoUrl={project?.repoUrl ?? ''} />
          </div>
        )}
        {visited.has('project') && (
          <div className={tab === 'project' ? 'h-full min-h-0' : 'hidden'}>
            <ProjectPane project={project} onProjectChange={onProjectChange} />
          </div>
        )}
      </div>
    </div>
  );
}
