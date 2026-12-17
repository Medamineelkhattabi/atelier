// Every change a coding agent session made to files, by file: each edit as a diff with the request it was made for,
// when, and whether it applied. A list of the files on the side; a file can be opened from a step ("All changes to
// this file"). Only changes made with the edit tools are here: files changed by a command or a script are not.

import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, FilePlus2, FileText } from 'lucide-react';
import { getClaudeSessionChanges } from '../../api/endpoints';
import { qk } from '../../api/keys';
import type { ClaudeSessionChanges, ClaudeSessionEdit } from '../../api/types';
import { Badge, ErrorState, LoadingState } from '../../components/ui';
import { cx } from '../../lib/cx';
import { formatDateTime, formatTime } from '../../lib/format';
import { LinesChanged } from './sessionParts';
import { liveInterval, useSessionStreamConnected } from './sessionStream';
import { HunksView } from './ToolDetail';

type ChangedFile = ClaudeSessionChanges['files'][number];

/** Files open at first: the newest few. */
const OPEN_AT_FIRST = 6;

function anchor(path: string): string {
  let hash = 0;
  for (let i = 0; i < path.length; i += 1) hash = (hash * 31 + path.charCodeAt(i)) | 0;
  return `change-${(hash >>> 0).toString(36)}`;
}

/** A path as shown: inside the session's folder, from there (the full path stays in the tooltip). */
export function shownPath(path: string, root: string | null | undefined): string {
  if (!root) return path;
  const clean = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = clean(root);
  const full = clean(path);
  return full.toLowerCase().startsWith(`${base.toLowerCase()}/`) ? full.slice(base.length + 1) : path;
}

function splitPath(path: string): { name: string; folder: string } {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return { name: parts[parts.length - 1] ?? path, folder: parts.slice(0, -1).join('/') };
}

export function ChangesView({
  sessionId,
  working,
  focus,
  root,
}: {
  sessionId: string;
  working: boolean;
  /** The session's folder: paths inside it are shown from there. */
  root?: string | null;
  /** A file to open and show (from a step's "All changes to this file"). */
  focus: { path: string; at: number } | null;
}) {
  const streamLive = useSessionStreamConnected();
  const query = useQuery({
    queryKey: qk.claudeSessionChanges(sessionId),
    queryFn: () => getClaudeSessionChanges(sessionId),
    refetchInterval: liveInterval(working ? 3_000 : false, streamLive),
  });
  const [filter, setFilter] = useState('');
  const [open, setOpen] = useState<Record<string, boolean>>({});

  // Newest first: the file changed last is the one most likely wanted.
  const files = useMemo(() => [...(query.data?.files ?? [])].sort((a, b) => (b.last_at ?? '').localeCompare(a.last_at ?? '')), [query.data]);
  const shown = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return needle ? files.filter((f) => f.path.toLowerCase().includes(needle)) : files;
  }, [files, filter]);
  const isOpen = (file: ChangedFile, index: number) => open[file.path] ?? index < OPEN_AT_FIRST;

  const focused = useRef<number | null>(null);
  useEffect(() => {
    if (!focus || !query.data || focused.current === focus.at) return;
    focused.current = focus.at;
    setFilter('');
    setOpen((value) => ({ ...value, [focus.path]: true }));
    window.requestAnimationFrame(() => document.getElementById(anchor(focus.path))?.scrollIntoView?.({ block: 'start', behavior: 'smooth' }));
  }, [focus, query.data]);

  if (query.isPending) return <LoadingState label="Loading the changes…" />;
  if (query.isError && !query.data) return <ErrorState error={query.error} title="The changes could not be loaded." onRetry={() => void query.refetch()} />;
  const data = query.data!;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <p className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
          {data.files.length === 0
            ? 'No file changed yet.'
            : `${data.files.length} file${data.files.length === 1 ? '' : 's'} changed in ${data.edits} edit${data.edits === 1 ? '' : 's'}`}
        </p>
        {data.files.length > 0 && <LinesChanged added={data.added} removed={data.removed} />}
      </div>
      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        Changes made with the edit tools, oldest first in each file. Files changed by a command or a script are not shown here.
        {data.truncated && ' Earlier changes of this long session are not shown.'}
      </p>

      {data.files.length > 0 && (
        <div className="grid gap-4 lg:grid-cols-[16rem_minmax(0,1fr)]">
          <nav aria-label="Changed files" className="lg:sticky lg:top-4 lg:max-h-[calc(100vh-6rem)] lg:self-start lg:overflow-auto">
            {files.length > 8 && (
              <input
                type="search"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder="Filter files"
                aria-label="Filter files"
                className="mb-2 h-8 w-full rounded-md border border-zinc-300 bg-white px-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
              />
            )}
            <ul className="space-y-0.5">
              {shown.map((file) => {
                const { name, folder } = splitPath(shownPath(file.path, root));
                return (
                  <li key={file.path}>
                    <a
                      href={`#${anchor(file.path)}`}
                      onClick={() => setOpen((value) => ({ ...value, [file.path]: true }))}
                      title={file.path}
                      className="flex items-center gap-2 rounded px-2 py-1 text-sm hover:bg-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500 dark:hover:bg-zinc-800"
                    >
                      {file.created ? <FilePlus2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-label="new file" /> : <FileText className="h-3.5 w-3.5 shrink-0 text-zinc-400" aria-hidden />}
                      <span className="min-w-0 flex-1 truncate">
                        {name}
                        {folder && <span className="ml-1 text-xs text-zinc-500 dark:text-zinc-400">{folder.split('/').slice(-2).join('/')}</span>}
                      </span>
                      <span className="shrink-0 text-xs">
                        <LinesChanged added={file.added} removed={file.removed} />
                      </span>
                    </a>
                  </li>
                );
              })}
            </ul>
          </nav>

          <ol aria-label="Changes by file" className="min-w-0 space-y-3">
            {shown.map((file, index) => (
              <li key={file.path} id={anchor(file.path)} className="scroll-mt-4">
                <FileChanges file={file} root={root} open={isOpen(file, index)} onToggle={() => setOpen((value) => ({ ...value, [file.path]: !isOpen(file, index) }))} />
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}

function FileChanges({ file, root, open, onToggle }: { file: ChangedFile; root?: string | null; open: boolean; onToggle: () => void }) {
  const refused = file.edits.filter((e) => e.status === 'failed').length;
  const shown = shownPath(file.path, root);
  return (
    <section aria-label={shown} className="rounded-lg border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500"
      >
        <ChevronRight className={cx('h-4 w-4 shrink-0 text-zinc-400 transition-transform', open && 'rotate-90')} aria-hidden />
        <span className="min-w-0 flex-1 break-all font-mono text-[0.8125rem] text-zinc-900 dark:text-zinc-100" title={file.path}>
          {shown}
        </span>
        {file.created && <Badge tone="green">New file</Badge>}
        <span className="shrink-0 text-xs text-zinc-500 dark:text-zinc-400">
          {file.edits.length} edit{file.edits.length === 1 ? '' : 's'}
          {refused > 0 && `, ${refused} refused`}
        </span>
        <span className="shrink-0 text-xs">
          <LinesChanged added={file.added} removed={file.removed} />
        </span>
      </button>
      {open && (
        <ol className="space-y-4 border-t border-zinc-200 px-3 py-3 dark:border-zinc-800">
          {file.edits.map((edit, index) => (
            <li key={edit.id || index}>
              <EditEntry edit={edit} path={shown} />
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function EditEntry({ edit, path }: { edit: ClaudeSessionEdit; path: string }) {
  const what = edit.kind === 'write' ? (edit.created ? 'Created the file' : 'Wrote the whole file') : edit.hunks.length > 1 ? `${edit.hunks.length} edits at once` : 'Edited';
  return (
    <div className={cx('space-y-1.5', edit.status === 'failed' && 'opacity-70')}>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-zinc-600 dark:text-zinc-400">
        <span className="font-medium text-zinc-800 dark:text-zinc-200">{what}</span>
        {edit.at && (
          <time dateTime={edit.at} title={formatDateTime(edit.at)}>
            {formatTime(edit.at)}
          </time>
        )}
        {edit.status !== 'failed' && <LinesChanged added={edit.added} removed={edit.removed} />}
        {edit.helper && <Badge>By a helper</Badge>}
        {edit.status === 'failed' && <Badge tone="red">Refused: nothing changed</Badge>}
        {edit.status === 'running' && <Badge tone="blue">Waiting for its result</Badge>}
      </p>
      {edit.request && (
        <p className="truncate text-xs text-zinc-500 dark:text-zinc-400" title={edit.request.text}>
          For your request: “{edit.request.text}”
        </p>
      )}
      {edit.omitted ? (
        <p className="text-xs text-zinc-500 dark:text-zinc-400">An older change of a very large session: its text is left out, its line counts are right.</p>
      ) : (
        <HunksView hunks={edit.hunks} kind={edit.kind} path={path} />
      )}
      {edit.truncated && <p className="text-xs text-zinc-500 dark:text-zinc-400">Very long text, cut here.</p>}
    </div>
  );
}
