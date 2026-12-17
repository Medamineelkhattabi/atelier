// Personal coding agent (named after the agent once the owner names it): the sessions the owner starts in Claude
// Code itself (the Claude app or `claude` in a terminal), each with its own agent name ("Nova"). Working sessions
// first under "Live now", with what each agent is doing and for how long; then the others, grouped by project (or
// folder), newest first. Read-only: Atelier shows them, it does not control them. The search lives in the address
// bar (?q=…), the project comes from the top bar.

import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { liveInterval, useSessionStreamConnected } from '../features/claude/sessionStream';
import { Link, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { Search, SquareTerminal } from 'lucide-react';
import { listClaudeSessions } from '../api/endpoints';
import { qk } from '../api/keys';
import type { ClaudeSession, ClaudeSessionListParams } from '../api/types';
import { Page } from '../components/Page';
import { Badge, Button, EmptyState, ErrorState, Input, LoadingState, Spinner } from '../components/ui';
import { AgentChip, LinesChanged, LiveDot, LiveTimer, SessionStatusBadge, SourceBadge, activityText, sessionAgent, sessionPlace } from '../features/claude/sessionParts';
import { ProjectFilterNote, useProjectSelection } from '../features/projects/ProjectContext';
import { useAgentNames } from '../lib/agentName';
import { cx } from '../lib/cx';
import { formatDateTime, formatRelative, truncate } from '../lib/format';
import { useDebounced, useNow } from '../lib/hooks';

const PAGE_SIZE = 50;

export function ClaudeCodePage() {
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState(params.get('q') ?? '');
  const q = useDebounced(search.trim(), 300);
  const { projectId } = useProjectSelection();
  const names = useAgentNames();

  const setQuery = (value: string) =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (value) next.set('q', value);
        else next.delete('q');
        return next;
      },
      { replace: true },
    );

  useEffect(() => {
    if ((params.get('q') ?? '') !== q) setQuery(q);
    // Only the debounced search goes into the address bar.
  }, [q]);

  const filter: ClaudeSessionListParams = { project_id: projectId ?? undefined, q: q || undefined };
  const streamLive = useSessionStreamConnected();
  const sessions = useInfiniteQuery({
    queryKey: qk.claudeSessionPages(filter),
    queryFn: ({ pageParam }) => listClaudeSessions({ ...filter, limit: PAGE_SIZE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((count, page) => count + page.items.length, 0);
      return last.items.length > 0 && loaded < last.total ? loaded : undefined;
    },
    refetchInterval: liveInterval(5_000, streamLive),
    placeholderData: keepPreviousData,
  });

  // New sessions can shift the pages between refreshes: show each session once.
  const items = useMemo(() => {
    const seen = new Set<string>();
    return (sessions.data?.pages ?? [])
      .flatMap((page) => page.items)
      .filter((session) => {
        if (seen.has(session.id)) return false;
        seen.add(session.id);
        return true;
      });
  }, [sessions.data]);
  const first = sessions.data?.pages[0];
  const total = first?.total ?? 0;
  const now = useNow(15_000);
  // Working sessions once, under "Live now", from every project even while the page shows one (whatever the owner
  // starts always shows); the others by project or folder (the API sends them newest first).
  const live = useMemo(() => first?.live ?? items.filter((session) => session.status === 'working'), [first, items]);
  const liveElsewhere = !!projectId && live.some((session) => session.project_id !== projectId);
  const groups = useMemo(() => groupSessions(items.filter((session) => session.status !== 'working')), [items]);

  return (
    <Page
      title={names.section}
      description={
        names.custom
          ? `Every session of ${names.custom}, as it happens. Read-only.`
          : 'Every session of your coding agent, as it happens. Read-only.'
      }
    >
      <div className="mx-auto max-w-5xl space-y-4">
        <ProjectFilterNote />
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative min-w-0 max-w-sm flex-1 basis-56">
            <label htmlFor="claude-search" className="sr-only">
              Search sessions
            </label>
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-zinc-400" aria-hidden />
            <Input id="claude-search" type="search" className="pl-8" placeholder="Search sessions" value={search} onChange={(event) => setSearch(event.target.value)} />
          </div>
          {sessions.isPlaceholderData && <Spinner label="Searching" />}
        </div>

        {sessions.isPending ? (
          <LoadingState label="Loading your sessions…" />
        ) : sessions.isError && !sessions.data ? (
          <ErrorState error={sessions.error} title="Your sessions could not be loaded." onRetry={() => void sessions.refetch()} />
        ) : first && !first.available ? (
          <Box>
            <EmptyState icon={<SquareTerminal className="h-5 w-5" aria-hidden />} title="Your coding agent's sessions folder was not found on this PC." />
          </Box>
        ) : items.length === 0 && live.length === 0 ? (
          <Box>
            {q ? (
              <EmptyState
                icon={<Search className="h-5 w-5" aria-hidden />}
                title="No session matches"
                action={
                  <Button
                    onClick={() => {
                      setSearch('');
                      setQuery('');
                    }}
                  >
                    Clear the search
                  </Button>
                }
              />
            ) : (
              <EmptyState icon={<SquareTerminal className="h-5 w-5" aria-hidden />} title="No session yet." />
            )}
          </Box>
        ) : (
          <>
            <p className="text-xs text-zinc-500 dark:text-zinc-400" aria-live="polite">
              {total === 1 ? '1 session' : `${total} sessions`}
              {items.length < total && `, showing the newest ${items.length}`}
            </p>
            {live.length > 0 && <SessionSection title={liveElsewhere ? 'Live now, in all projects' : 'Live now'} sessions={live} now={now} />}
            {groups.map((group) => (
              <SessionSection key={group.name} title={group.name} sessions={group.sessions} now={now} />
            ))}
            {sessions.hasNextPage && (
              <div className="flex justify-center">
                <Button onClick={() => void sessions.fetchNextPage()} loading={sessions.isFetchingNextPage}>
                  Show more
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </Page>
  );
}

/** Sessions by their group (project, else folder), in the order the groups first appear (newest first). */
function groupSessions(sessions: ClaudeSession[]): { name: string; sessions: ClaudeSession[] }[] {
  const groups = new Map<string, ClaudeSession[]>();
  for (const session of sessions) {
    const name = session.group || sessionPlace(session) || 'Other folders';
    const list = groups.get(name);
    if (list) list.push(session);
    else groups.set(name, [session]);
  }
  return [...groups.entries()].map(([name, list]) => ({ name, sessions: list }));
}

function SessionSection({ title, sessions, now }: { title: string; sessions: ClaudeSession[]; now: number }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="space-y-1.5">
      <div className="flex items-center gap-2">
        <h2 id={headingId} className="min-w-0 break-words text-sm font-semibold text-zinc-800 dark:text-zinc-100">
          {title}
        </h2>
        <Badge tone="gray" title={sessions.length === 1 ? '1 session' : `${sessions.length} sessions`}>
          {sessions.length}
        </Badge>
      </div>
      <ul className="divide-y divide-zinc-100 overflow-hidden rounded-lg border border-zinc-200 bg-white dark:divide-zinc-800 dark:border-zinc-800 dark:bg-zinc-900">
        {sessions.map((session) => (
          <SessionRow key={session.id} session={session} now={now} />
        ))}
      </ul>
    </section>
  );
}

function Box({ children }: { children: ReactNode }) {
  return <div className="rounded-lg border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">{children}</div>;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The last prompt, unless the title already says it (the title is often the first prompt, shortened). */
function lastPromptLine(session: ClaudeSession): string | null {
  if (!session.last_prompt) return null;
  const prompt = oneLine(session.last_prompt);
  const title = oneLine(session.title).replace(/(…|\.\.\.)$/, '').trim();
  if (!prompt || (title && prompt.startsWith(title))) return null;
  return truncate(prompt, 160);
}

function SessionRow({ session, now }: { session: ClaudeSession; now: number }) {
  const agent = sessionAgent(session);
  const place = sessionPlace(session);
  const prompt = lastPromptLine(session);
  const working = session.status === 'working';
  return (
    <li className="relative flex flex-wrap items-start gap-x-3 gap-y-1.5 px-4 py-2.5 hover:bg-zinc-50 focus-within:bg-zinc-50 dark:hover:bg-zinc-800/40 dark:focus-within:bg-zinc-800/40">
      <div className="min-w-0 flex-1 basis-56">
        <div className="flex items-baseline gap-2">
          {working && (
            <span className="relative -top-px">
              <LiveDot />
            </span>
          )}
          <AgentChip name={agent} />
          <Link
            to={`/coding-agent/${encodeURIComponent(session.id)}`}
            className={cx(
              'line-clamp-2 min-w-0 break-words text-sm font-medium text-zinc-900 dark:text-zinc-100',
              'after:absolute after:inset-0 after:rounded-md focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-accent-500',
            )}
          >
            {session.title || 'Session without a title'}
          </Link>
        </div>
        {working && session.activity && (
          <p className="mt-0.5 flex min-w-0 items-center gap-2 text-sm text-emerald-800 dark:text-emerald-300">
            <span className="min-w-0 truncate">{`${agent} · ${activityText(session.activity)}`}</span>
            <LiveTimer since={session.activity.since} />
          </p>
        )}
        {prompt && <p className="mt-0.5 truncate text-sm text-zinc-600 dark:text-zinc-400">{prompt}</p>}
        <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-zinc-500 dark:text-zinc-400">
          {place && (
            <span className="min-w-0 break-words" title={session.folder ?? undefined}>
              {place}
              <span aria-hidden> ·</span>
            </span>
          )}
          {(session.lines_added !== null || session.lines_removed !== null) && (
            <span>
              <LinesChanged added={session.lines_added} removed={session.lines_removed} />
              <span aria-hidden> ·</span>
            </span>
          )}
          <time dateTime={session.updated_at} title={formatDateTime(session.updated_at)}>
            {formatRelative(session.updated_at, now)}
          </time>
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <SourceBadge source={session.source} />
        <SessionStatusBadge status={session.status} />
      </div>
    </li>
  );
}
