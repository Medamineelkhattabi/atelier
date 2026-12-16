// One Claude Code session, read-only: what the owner typed, Claude's answers and each tool it used,
// oldest first. It runs in Claude Code, not in Atelier: no approvals, no stop button. While it works
// the page refreshes every 3 s without moving what is on screen.

import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { CircleX, SquareTerminal } from 'lucide-react';
import { ApiError } from '../api/client';
import { getClaudeSession } from '../api/endpoints';
import { qk } from '../api/keys';
import type { ClaudeSessionItem } from '../api/types';
import { Page } from '../components/Page';
import { Badge, ButtonLink, CodeBlock, Disclosure, EmptyState, ErrorState, JsonBlock, LoadingState, Mono } from '../components/ui';
import { LinesChanged, SessionStatusBadge, SourceBadge } from '../features/claude/sessionParts';
import { formatDateTime, formatRelative, formatTime } from '../lib/format';
import { useNow } from '../lib/hooks';
import { Markdown } from '../lib/markdown';

const BACK = { to: '/claude-code', label: 'Claude Code' };

export function ClaudeSessionPage() {
  const { sessionId = '' } = useParams();
  const query = useQuery({
    queryKey: qk.claudeSession(sessionId),
    queryFn: () => getClaudeSession(sessionId),
    enabled: !!sessionId,
    refetchInterval: (q) => (q.state.data?.session.status === 'working' ? 3_000 : false),
  });
  const now = useNow(15_000);

  if (query.isPending) {
    return (
      <Page title="Claude Code" back={BACK}>
        <LoadingState label="Loading the session…" />
      </Page>
    );
  }
  if (query.isError) {
    const notFound = query.error instanceof ApiError && query.error.status === 404;
    return (
      <Page title="Claude Code" back={BACK}>
        {notFound ? (
          <EmptyState
            icon={<SquareTerminal className="h-5 w-5" aria-hidden />}
            title="This session was not found."
            action={<ButtonLink to={BACK.to}>All sessions</ButtonLink>}
          />
        ) : (
          <ErrorState error={query.error} title="This session could not be loaded." onRetry={() => void query.refetch()} />
        )}
      </Page>
    );
  }

  const { session, items, truncated, files_changed: files } = query.data;
  return (
    <Page
      title={session.title || 'Claude Code session'}
      documentTitle={`${session.title || 'Session'} · Claude Code`}
      back={BACK}
      description="Read-only: this session runs in Claude Code, not in Atelier."
    >
      <div className="mx-auto max-w-4xl space-y-4">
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

        <SessionTimeline items={items} truncated={truncated} />
      </div>
    </Page>
  );
}

// ------------------------------------------------------------------ timeline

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

function SessionTimeline({ items, truncated }: { items: ClaudeSessionItem[]; truncated: boolean }) {
  const listRef = useRef<HTMLOListElement>(null);
  useScrollAnchor(listRef, items);
  const keys = itemKeys(items);
  return (
    <div className="space-y-3">
      {truncated && <p className="text-xs text-zinc-500 dark:text-zinc-400">Earlier steps of this long session are not shown.</p>}
      {items.length === 0 ? (
        <p className="text-sm text-zinc-500 dark:text-zinc-400">Nothing in this session yet.</p>
      ) : (
        // The browser's own scroll anchoring is off here: useScrollAnchor does it, once.
        <ol ref={listRef} aria-label="Session" className="space-y-3" style={{ overflowAnchor: 'none' }}>
          {items.map((item, index) => (
            <li key={keys[index]} data-key={keys[index]}>
              {item.kind === 'prompt' ? <PromptItem text={item.text} at={item.at} /> : item.kind === 'reply' ? <ReplyItem text={item.text} at={item.at} /> : <ToolItem item={item} />}
            </li>
          ))}
        </ol>
      )}
    </div>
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

/** Claude's answer, its Markdown shown as formatting (React elements only, never raw HTML). */
function ReplyItem({ text, at }: { text: string; at: string | null }) {
  return (
    <div className="min-w-0">
      <p className="mb-0.5 flex items-center gap-2 text-xs font-semibold text-zinc-600 dark:text-zinc-300">
        Claude <When at={at} />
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
 * items of a long session leaving the window): remembers the first item on screen and where it was,
 * and after each change scrolls by however much that item moved.
 */
function useScrollAnchor(listRef: RefObject<HTMLElement>, version: unknown) {
  const anchor = useRef<{ key: string; top: number } | null>(null);

  const capture = useCallback(() => {
    const list = listRef.current;
    anchor.current = null;
    if (!list) return;
    for (const child of Array.from(list.children) as HTMLElement[]) {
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
      const element = (Array.from(list.children) as HTMLElement[]).find((child) => child.dataset.key === previous.key);
      const moved = element ? element.getBoundingClientRect().top - previous.top : 0;
      if (Math.abs(moved) >= 1) window.scrollBy(0, moved);
    }
    capture();
  }, [version, capture, listRef]);
}
