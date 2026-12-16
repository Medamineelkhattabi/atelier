// One session of the personal coding agent (Claude Code), read-only, with its own agent name (e.g. "Nova", which the
// owner can rename). While it works, a "Now" panel says what its agent is doing and for how long, with its last
// actions. Two views, like the Live Workspace: Steps (what the owner typed, the agent's answers and each tool it
// used, oldest first, grouped by request) and Detailed map (the session as a graph: requests in a row, each one's
// actions flowing down from it). It runs outside Atelier: no approvals, no stop button; a message can be sent into
// it from the box under the steps. While it works (or a message sent from here runs) the page refreshes (steps
// every 3 s, map every 2 s) without moving what is on screen.

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { liveInterval, useSessionStreamConnected } from '../features/claude/sessionStream';
import { useParams } from 'react-router-dom';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { Check, CircleX, LoaderCircle, SquareTerminal } from 'lucide-react';
import { ApiError } from '../api/client';
import { getClaudeSession, getClaudeSessionGraph } from '../api/endpoints';
import { qk } from '../api/keys';
import type { ClaudeSession, ClaudeSessionGraph, ClaudeSessionItem, TaskGraphNode } from '../api/types';
import { Page } from '../components/Page';
import { Badge, ButtonLink, CodeBlock, Disclosure, EmptyState, ErrorState, JsonBlock, LoadingState, Mono } from '../components/ui';
import { SessionAgentName } from '../features/claude/SessionAgentName';
import { SessionComposer, useSessionMessages } from '../features/claude/SessionComposer';
import { LinesChanged, LiveTimer, SessionStatusBadge, SourceBadge, nowText, sessionAgent } from '../features/claude/sessionParts';
import { sessionRoles } from '../features/workspace/graphText';
import { MapView } from '../features/workspace/MapView';
import { ViewSwitch, type WorkspaceView } from '../features/workspace/TaskHeader';
import { useAgentNames } from '../lib/agentName';
import { formatDateTime, formatRelative, formatTime } from '../lib/format';
import { useNow } from '../lib/hooks';
import { Markdown } from '../lib/markdown';

/** The chosen view, remembered per browser (apart from the Live Workspace's). */
export const SESSION_VIEW_STORAGE_KEY = 'pae.coding-agent.view';

function initialView(): WorkspaceView {
  try {
    if (window.localStorage.getItem(SESSION_VIEW_STORAGE_KEY) !== 'map') return 'steps';
    // Small screens show the steps first, whatever was chosen on a large one.
    return typeof window.matchMedia !== 'function' || window.matchMedia('(min-width: 1024px)').matches ? 'map' : 'steps';
  } catch {
    return 'steps';
  }
}

function storeView(view: WorkspaceView): void {
  try {
    window.localStorage.setItem(SESSION_VIEW_STORAGE_KEY, view);
  } catch {
    // Storage unavailable: the choice lasts for this page only.
  }
}

export function ClaudeSessionPage() {
  const { sessionId = '' } = useParams();
  return <SessionScreen key={sessionId} sessionId={sessionId} />;
}

function SessionScreen({ sessionId }: { sessionId: string }) {
  const names = useAgentNames();
  const streamLive = useSessionStreamConnected();
  const back = { to: '/coding-agent', label: names.section };
  // A message sent from here that still runs counts as working: the steps and the map follow it live.
  const messages = useSessionMessages(sessionId);
  const sending = messages.running;
  const query = useQuery({
    queryKey: qk.claudeSession(sessionId),
    queryFn: () => getClaudeSession(sessionId),
    enabled: !!sessionId,
    refetchInterval: (q) => liveInterval(q.state.data?.session.status === 'working' || sending ? 3_000 : false, streamLive),
  });
  const [view, setView] = useState<WorkspaceView>(initialView);
  const changeView = (next: WorkspaceView) => {
    setView(next);
    storeView(next);
  };
  const [selected, setSelected] = useState<string | null>(null);
  const working = query.data?.session.status === 'working' || sending;
  const graphQuery = useQuery({
    queryKey: qk.claudeSessionGraph(sessionId),
    queryFn: () => getClaudeSessionGraph(sessionId),
    enabled: !!sessionId && view === 'map' && query.isSuccess,
    refetchInterval: (q) => liveInterval(working || q.state.data?.status === 'running' ? 2_000 : false, streamLive),
  });
  const now = useNow(15_000);

  if (query.isPending) {
    return (
      <Page title={names.section} back={back}>
        <LoadingState label="Loading the session…" />
      </Page>
    );
  }
  if (query.isError) {
    const notFound = query.error instanceof ApiError && query.error.status === 404;
    return (
      <Page title={names.section} back={back}>
        {notFound ? (
          <EmptyState
            icon={<SquareTerminal className="h-5 w-5" aria-hidden />}
            title="This session was not found."
            action={<ButtonLink to={back.to}>All sessions</ButtonLink>}
          />
        ) : (
          <ErrorState error={query.error} title="This session could not be loaded." onRetry={() => void query.refetch()} />
        )}
      </Page>
    );
  }

  const { session, items, truncated, files_changed: files } = query.data;
  const map = view === 'map';
  const agent = sessionAgent(session);
  // Where the session runs: the coding agent's name when the owner chose one (never "Claude Code" here).
  const runsIn = names.custom || 'your coding agent';
  return (
    <Page
      wide={map}
      title={session.title || 'Session without a title'}
      aside={<SessionAgentName session={session} />}
      documentTitle={`${session.title || 'Session'} · ${names.section}`}
      back={back}
      description={`Read-only: this session runs in ${runsIn}, not in Atelier.`}
    >
      <div className={map ? 'space-y-4' : 'mx-auto max-w-4xl space-y-4'}>
        <div className="max-w-4xl space-y-4">
          <NowPanel session={session} items={items} agent={agent} />

          <section aria-label="About this session" className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <SessionStatusBadge status={session.status} />
              <SourceBadge source={session.source} />
              {session.project_name && (
                <Badge tone="accent" title="The Atelier project that owns this folder">
                  {session.project_name}
                </Badge>
              )}
            </div>
            {session.folder && (
              <p className="break-all text-zinc-700 dark:text-zinc-300">
                <Mono>{session.folder}</Mono>
              </p>
            )}
            <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-zinc-500 dark:text-zinc-400">
              {session.started_at && (
                <span>
                  Started {formatDateTime(session.started_at)}
                  <span aria-hidden> ·</span>
                </span>
              )}
              <span>
                Last activity{' '}
                <time dateTime={session.updated_at} title={formatDateTime(session.updated_at)}>
                  {formatRelative(session.updated_at, now)}
                </time>
              </span>
              {session.model && (
                <span>
                  <span aria-hidden>· </span>
                  {session.model}
                </span>
              )}
              {(session.lines_added !== null || session.lines_removed !== null) && (
                <span>
                  <span aria-hidden>· </span>
                  <LinesChanged added={session.lines_added} removed={session.lines_removed} />
                </span>
              )}
            </p>
          </section>

          {files.length > 0 && (
            <Disclosure summary={`Files changed (${files.length})`}>
              <ul aria-label="Files changed" className="space-y-0.5 rounded-md border border-zinc-200 bg-white px-3 py-2 dark:border-zinc-800 dark:bg-zinc-900">
                {files.map((file) => (
                  <li key={file} className="break-all text-zinc-700 dark:text-zinc-300">
                    <Mono>{file}</Mono>
                  </li>
                ))}
              </ul>
            </Disclosure>
          )}

          <ViewSwitch view={view} onChange={changeView} />
        </div>

        {map ? (
          <SessionMap query={graphQuery} selected={selected} onSelectedChange={setSelected} runsIn={runsIn} />
        ) : (
          <SessionTimeline items={items} truncated={truncated} agent={agent} />
        )}

        <div className="max-w-4xl">
          <SessionComposer sessionId={sessionId} agent={agent} brand={names.custom} messages={messages.query} />
        </div>
      </div>
    </Page>
  );
}

// ------------------------------------------------------------------ now (while it works)

type ToolEntry = Extract<ClaudeSessionItem, { kind: 'tool' }>;

/** Like Claude Code's own status line: what the session's agent is doing now, for how long, and its last 5 actions. */
function NowPanel({ session, items, agent }: { session: ClaudeSession; items: ClaudeSessionItem[]; agent: string }) {
  const headingId = useId();
  if (session.status !== 'working') return null;
  const activity = session.activity;
  const text = nowText(agent, activity);
  const tools = items.filter((item): item is ToolEntry => item.kind === 'tool').slice(-5);
  return (
    <section
      aria-labelledby={headingId}
      className="rounded-lg border border-emerald-200 bg-emerald-50/60 px-3 py-2.5 dark:border-emerald-900 dark:bg-emerald-950/30"
    >
      <div className="flex min-w-0 items-center gap-2">
        <LoaderCircle className="h-4 w-4 shrink-0 animate-spin text-emerald-600 dark:text-emerald-400" aria-hidden />
        <h2 id={headingId} className="shrink-0 text-sm font-semibold text-emerald-900 dark:text-emerald-100">
          Now
        </h2>
        <p className="min-w-0 flex-1 truncate text-sm text-zinc-800 dark:text-zinc-200" title={text}>
          {text}
        </p>
        {activity?.since && <LiveTimer since={activity.since} />}
      </div>
      {tools.length > 0 && (
        <ol aria-label="Last actions" className="mt-2 space-y-0.5 pl-6">
          {tools.map((tool) => (
            <li key={tool.id} className="flex min-w-0 items-center gap-2 text-xs text-zinc-700 dark:text-zinc-300">
              <ActionMark state={tool.is_error ? 'failed' : tool.output === null ? 'running' : 'done'} />
              <Mono className="min-w-0 truncate">{tool.summary || tool.name}</Mono>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function ActionMark({ state }: { state: 'running' | 'done' | 'failed' }) {
  if (state === 'running') {
    return (
      <span className="inline-flex shrink-0 text-blue-600 dark:text-blue-400" title="Running">
        <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden />
        <span className="sr-only">running</span>
      </span>
    );
  }
  if (state === 'failed') {
    return (
      <span className="inline-flex shrink-0 text-red-600 dark:text-red-400" title="Failed">
        <CircleX className="h-3.5 w-3.5" aria-hidden />
        <span className="sr-only">failed</span>
      </span>
    );
  }
  return (
    <span className="inline-flex shrink-0 text-emerald-600 dark:text-emerald-400" title="Done">
      <Check className="h-3.5 w-3.5" aria-hidden />
      <span className="sr-only">done</span>
    </span>
  );
}

// ------------------------------------------------------------------ detailed map

/** The box happening right now: the running action (or helper) of the running request, else that request. */
export function liveNodeOf(graph: ClaudeSessionGraph): string | null {
  const roles = sessionRoles(graph);
  const running = graph.nodes.filter((n): n is TaskGraphNode => n.kind === 'task' && n.status === 'running');
  const action = [...running].reverse().find((n) => roles.get(n.id) !== 'request');
  return (action ?? running[running.length - 1])?.id ?? null;
}

function SessionMap({
  query,
  selected,
  onSelectedChange,
  runsIn,
}: {
  query: UseQueryResult<ClaudeSessionGraph>;
  selected: string | null;
  onSelectedChange: (id: string | null) => void;
  runsIn: string;
}) {
  const graph = query.data;
  const liveId = useMemo(() => (graph ? liveNodeOf(graph) : null), [graph]);
  // A failed refresh keeps the map already shown; the next refresh tries again.
  if (!graph) {
    return query.isError ? (
      <ErrorState error={query.error} title="The map of this session could not be loaded." onRetry={() => void query.refetch()} />
    ) : (
      <LoadingState label="Loading the map…" />
    );
  }
  return (
    <div className="space-y-2">
      {graph.truncated && <p className="text-xs text-zinc-500 dark:text-zinc-400">Earlier requests of this long session are not on the map.</p>}
      <MapView graph={graph} selected={selected} onSelectedChange={onSelectedChange} source="session" liveId={liveId} sessionRunsIn={runsIn} />
    </div>
  );
}

// ------------------------------------------------------------------ steps, grouped by request

/** Keys that stay the same across refreshes, even when the oldest items leave a long session's window. */
function itemKeys(items: ClaudeSessionItem[]): string[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = item.kind === 'tool' ? `tool:${item.id}` : `${item.kind}:${item.at ?? ''}:${item.text.slice(0, 40)}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count ? `${base}#${count}` : base;
  });
}

interface RequestGroup {
  key: string;
  /** 1 for the first typed prompt shown; null for items shown before any prompt (the start of a long session left out). */
  number: number | null;
  entries: { item: ClaudeSessionItem; key: string }[];
}

/** Each typed prompt starts a request; its replies and tool uses follow it. */
export function groupByRequest(items: ClaudeSessionItem[], keys: string[] = itemKeys(items)): RequestGroup[] {
  const groups: RequestGroup[] = [];
  let number = 0;
  items.forEach((item, index) => {
    const key = keys[index]!;
    if (item.kind === 'prompt') {
      number += 1;
      groups.push({ key, number, entries: [] });
    } else if (groups.length === 0) {
      groups.push({ key, number: null, entries: [] });
    }
    groups[groups.length - 1]!.entries.push({ item, key });
  });
  return groups;
}

function SessionTimeline({ items, truncated, agent }: { items: ClaudeSessionItem[]; truncated: boolean; agent: string }) {
  const listRef = useRef<HTMLOListElement>(null);
  useScrollAnchor(listRef, items);
  const groups = groupByRequest(items);
  return (
    <div className="space-y-3">
      {truncated && (
        <p className="text-xs text-zinc-500 dark:text-zinc-400">
          Earlier steps of this long session are not shown. Requests are counted from the first one shown.
        </p>
      )}
      {items.length === 0 ? (
        <p className="text-sm text-zinc-500 dark:text-zinc-400">Nothing in this session yet.</p>
      ) : (
        // The browser's own scroll anchoring is off here: useScrollAnchor does it, once.
        <ol ref={listRef} aria-label="Session" className="space-y-6" style={{ overflowAnchor: 'none' }}>
          {groups.map((group) => (
            <li key={group.key}>
              <RequestSection group={group} agent={agent} />
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function RequestSection({ group, agent }: { group: RequestGroup; agent: string }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId} className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
        <span>{group.number === null ? 'Earlier request (its start is not shown)' : `Request ${group.number}`}</span>
        <span aria-hidden className="h-px flex-1 bg-zinc-200 dark:bg-zinc-800" />
      </h2>
      <ol aria-labelledby={headingId} className="space-y-3">
        {group.entries.map(({ item, key }) => (
          <li key={key} data-key={key}>
            {item.kind === 'prompt' ? <PromptItem text={item.text} at={item.at} /> : item.kind === 'reply' ? <ReplyItem text={item.text} at={item.at} speaker={agent} /> : <ToolItem item={item} />}
          </li>
        ))}
      </ol>
    </section>
  );
}

function When({ at }: { at: string | null }) {
  if (!at) return null;
  return (
    <time dateTime={at} title={formatDateTime(at)} className="font-normal text-zinc-500 dark:text-zinc-400">
      {formatTime(at)}
    </time>
  );
}

/** What the owner typed: a chat bubble on the right. */
function PromptItem({ text, at }: { text: string; at: string | null }) {
  return (
    <div className="flex justify-end">
      <div className="min-w-0 max-w-[85%] rounded-lg bg-accent-50 px-3 py-2 ring-1 ring-inset ring-accent-200 dark:bg-accent-950/50 dark:ring-accent-900">
        <p className="mb-0.5 flex items-center gap-2 text-xs font-semibold text-accent-800 dark:text-accent-200">
          You <When at={at} />
        </p>
        <p className="max-h-96 overflow-auto whitespace-pre-wrap break-words text-sm text-zinc-900 dark:text-zinc-100">{text}</p>
      </div>
    </div>
  );
}

/** The agent's answer, its Markdown shown as formatting (React elements only, never raw HTML). */
function ReplyItem({ text, at, speaker }: { text: string; at: string | null; speaker: string }) {
  return (
    <div className="min-w-0">
      <p className="mb-0.5 flex items-center gap-2 text-xs font-semibold text-zinc-600 dark:text-zinc-300">
        {speaker} <When at={at} />
      </p>
      <Markdown text={text} />
    </div>
  );
}

/** One tool use on one line; its input and output on demand. */
function ToolItem({ item }: { item: Extract<ClaudeSessionItem, { kind: 'tool' }> }) {
  return (
    <Disclosure
      summary={
        <span className="flex min-w-0 items-center gap-1.5 text-left">
          <Mono className="min-w-0 break-all text-xs">{item.summary || item.name}</Mono>
          {item.is_error && (
            <span className="inline-flex shrink-0 items-center text-red-600 dark:text-red-400" title="Failed">
              <CircleX className="h-3.5 w-3.5" aria-hidden />
              <span className="sr-only">failed</span>
            </span>
          )}
        </span>
      }
    >
      <div className="space-y-2 pl-5">
        <div>
          <p className="mb-1 text-xs font-medium text-zinc-500 dark:text-zinc-400">Input</p>
          <JsonBlock value={item.input} maxHeight="max-h-64" />
        </div>
        <div>
          <p className={item.is_error ? 'mb-1 text-xs font-medium text-red-700 dark:text-red-400' : 'mb-1 text-xs font-medium text-zinc-500 dark:text-zinc-400'}>
            {item.is_error ? 'Error' : 'Output'}
          </p>
          {item.output ? <CodeBlock maxHeight="max-h-64">{item.output}</CodeBlock> : <p className="text-xs text-zinc-500 dark:text-zinc-400">No output.</p>}
        </div>
      </div>
    </Disclosure>
  );
}

// ------------------------------------------------------------------ scroll

/**
 * Keeps what the owner is reading in place when the list changes under it (a refresh, or the oldest
 * items of a long session leaving the window): remembers the first item on screen (an element with
 * data-key) and where it was, and after each change scrolls by however much that item moved.
 */
function useScrollAnchor(listRef: RefObject<HTMLElement>, version: unknown) {
  const anchor = useRef<{ key: string; top: number } | null>(null);

  const capture = useCallback(() => {
    const list = listRef.current;
    anchor.current = null;
    if (!list) return;
    for (const child of Array.from(list.querySelectorAll<HTMLElement>('[data-key]'))) {
      const rect = child.getBoundingClientRect();
      if (rect.bottom > 0) {
        anchor.current = { key: child.dataset.key ?? '', top: rect.top };
        return;
      }
    }
  }, [listRef]);

  useEffect(() => {
    window.addEventListener('scroll', capture, { passive: true });
    window.addEventListener('resize', capture, { passive: true });
    return () => {
      window.removeEventListener('scroll', capture);
      window.removeEventListener('resize', capture);
    };
  }, [capture]);

  useLayoutEffect(() => {
    const list = listRef.current;
    const previous = anchor.current;
    if (list && previous?.key) {
      const element = Array.from(list.querySelectorAll<HTMLElement>('[data-key]')).find((child) => child.dataset.key === previous.key);
      const moved = element ? element.getBoundingClientRect().top - previous.top : 0;
      if (Math.abs(moved) >= 1) window.scrollBy(0, moved);
    }
    capture();
  }, [version, capture, listRef]);
}
