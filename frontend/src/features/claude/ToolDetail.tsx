// What one action of a coding agent session did, shown for a person rather than as raw data: a command and its
// output like a terminal, an edit as a diff, a file written as its new lines, a to-do list as a checklist, a recap as
// text. Anything else shows its input and output. The raw data stays one click away.

import { useMemo, type ReactNode } from 'react';
import { CheckCircle2, Circle, CircleDot } from 'lucide-react';
import type { ClaudeSessionItem } from '../../api/types';
import { CodeBlock, Disclosure, JsonBlock, Mono } from '../../components/ui';
import { cx } from '../../lib/cx';
import { diffLines, foldUnchanged } from '../../lib/lineDiff';
import { KINDS, TOOL_KIND, type ActionKind } from './SessionCanvas';

export type ToolEntry = Extract<ClaudeSessionItem, { kind: 'tool' }>;

const RUN_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor']);
const CUT = /… \[(\d+) more characters\]$/;

/** The kind of work of a step (the backend's `category`, else from its tool's name). */
export function toolKind(item: Pick<ToolEntry, 'name' | 'category'>): ActionKind {
  if (item.category && item.category in KINDS) return item.category as ActionKind;
  if (item.name.startsWith('mcp__')) return 'tool';
  if (RUN_TOOLS.has(item.name)) return 'run';
  return TOOL_KIND[item.name] ?? 'other';
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** A string the backend shortened ends with "… [N more characters]": the text, and whether it was cut. */
function uncut(value: unknown): { value: string; cut: boolean } {
  const raw = text(value);
  const match = CUT.exec(raw);
  return match ? { value: raw.slice(0, match.index), cut: true } : { value: raw, cut: false };
}

export interface Hunk {
  old: string;
  new: string;
  all: boolean;
}

/** The (old, new) text pairs of an edit step, from its input; null for any other step. */
export function inputHunks(item: Pick<ToolEntry, 'name' | 'input'>): { hunks: Hunk[]; cut: boolean } | null {
  const input = item.input ?? {};
  let pairs: { old: unknown; new: unknown; all: unknown }[];
  if (item.name === 'Edit') pairs = [{ old: input.old_string, new: input.new_string, all: input.replace_all }];
  else if (item.name === 'MultiEdit' && Array.isArray(input.edits))
    pairs = (input.edits as Record<string, unknown>[]).map((e) => ({ old: e?.old_string, new: e?.new_string, all: e?.replace_all }));
  else if (item.name === 'Write') pairs = [{ old: '', new: input.content, all: false }];
  else if (item.name === 'NotebookEdit') pairs = [{ old: '', new: input.new_source, all: false }];
  else return null;
  let cut = false;
  const hunks = pairs.map((pair) => {
    const before = uncut(pair.old);
    const after = uncut(pair.new);
    cut = cut || before.cut || after.cut;
    return { old: before.value, new: after.value, all: pair.all === true };
  });
  return { hunks, cut };
}

// ------------------------------------------------------------------ diff

/** Old text → new text, line by line: removed lines in red, added in green, long unchanged runs folded. */
export function DiffView({ before, after, maxHeight = 'max-h-96', label }: { before: string; after: string; maxHeight?: string; label?: string }) {
  const rows = useMemo(() => foldUnchanged(diffLines(before, after)), [before, after]);
  if (rows.length === 0) return <p className="text-xs text-zinc-500 dark:text-zinc-400">No lines (an empty text).</p>;
  return (
    <div
      role="group"
      aria-label={label ?? 'Changes'}
      className={cx('overflow-auto rounded-md border border-zinc-200 bg-white font-mono text-xs leading-5 dark:border-zinc-800 dark:bg-zinc-950', maxHeight)}
    >
      <div className="min-w-fit py-1">
        {rows.map((row, index) =>
          row.type === 'fold' ? (
            <div key={index} className="select-none bg-zinc-50 px-3 text-zinc-500 dark:bg-zinc-900 dark:text-zinc-400">
              ⋯ {row.count} unchanged line{row.count === 1 ? '' : 's'}
            </div>
          ) : row.type === 'add' ? (
            <ins key={index} className="block whitespace-pre bg-emerald-50 px-3 text-emerald-950 no-underline dark:bg-emerald-500/10 dark:text-emerald-100">
              <span aria-hidden className="mr-2 select-none text-emerald-600 dark:text-emerald-400">
                +
              </span>
              {row.text || ' '}
            </ins>
          ) : row.type === 'del' ? (
            <del key={index} className="block whitespace-pre bg-red-50 px-3 text-red-950 no-underline dark:bg-red-500/10 dark:text-red-100">
              <span aria-hidden className="mr-2 select-none text-red-600 dark:text-red-400">
                −
              </span>
              {row.text || ' '}
            </del>
          ) : (
            <div key={index} className="whitespace-pre px-3 text-zinc-600 dark:text-zinc-400">
              <span aria-hidden className="mr-2 select-none">
                {' '}
              </span>
              {row.text || ' '}
            </div>
          ),
        )}
      </div>
    </div>
  );
}

/** Every text pair of one change, each as a diff. */
export function HunksView({ hunks, kind, path }: { hunks: Hunk[]; kind: 'edit' | 'write' | 'notebook'; path: string | null }) {
  return (
    <div className="space-y-2">
      {hunks.map((hunk, index) => (
        <div key={index} className="space-y-1">
          {hunk.all && <p className="text-xs text-zinc-500 dark:text-zinc-400">Every occurrence was replaced.</p>}
          <DiffView
            before={hunk.old}
            after={hunk.new}
            label={`${kind === 'write' ? 'New content' : 'Change'}${hunks.length > 1 ? ` ${index + 1} of ${hunks.length}` : ''}${path ? ` in ${path}` : ''}`}
          />
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ one step

function Labelled({ label, tone = 'normal', children }: { label: string; tone?: 'normal' | 'error'; children: ReactNode }) {
  return (
    <div>
      <p className={cx('mb-1 text-xs font-medium', tone === 'error' ? 'text-red-700 dark:text-red-400' : 'text-zinc-500 dark:text-zinc-400')}>{label}</p>
      {children}
    </div>
  );
}

function Output({ item, label = 'Output' }: { item: ToolEntry; label?: string }) {
  if (!item.output) {
    return <p className="text-xs text-zinc-500 dark:text-zinc-400">{item.finished_at === null && !item.is_error ? 'No result yet.' : 'No output.'}</p>;
  }
  return (
    <Labelled label={item.is_error ? 'Error' : label} tone={item.is_error ? 'error' : 'normal'}>
      <CodeBlock maxHeight="max-h-64">{item.output}</CodeBlock>
    </Labelled>
  );
}

const PLAN_MARK = {
  completed: { icon: CheckCircle2, className: 'text-emerald-600 dark:text-emerald-400', label: 'done' },
  in_progress: { icon: CircleDot, className: 'text-accent-600 dark:text-accent-400', label: 'in progress' },
  pending: { icon: Circle, className: 'text-zinc-400 dark:text-zinc-500', label: 'to do' },
} as const;

export function Checklist({ items, label }: { items: { content: string; status: string }[]; label: string }) {
  return (
    <ol aria-label={label} className="space-y-1">
      {items.map((item, index) => {
        const mark = PLAN_MARK[item.status as keyof typeof PLAN_MARK] ?? PLAN_MARK.pending;
        const Icon = mark.icon;
        return (
          <li key={index} className="flex items-start gap-2 text-sm">
            <Icon className={cx('mt-0.5 h-4 w-4 shrink-0', mark.className)} aria-hidden />
            <span className={cx('min-w-0', item.status === 'completed' && 'text-zinc-500 line-through decoration-zinc-300 dark:text-zinc-400 dark:decoration-zinc-600')}>
              {item.content}
              <span className="sr-only"> ({mark.label})</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function planText(input: Record<string, unknown>): string {
  const parts: string[] = [];
  if (input.advance === true) parts.push('Finished the step at work and started the next one.');
  if (Array.isArray(input.done) && input.done.length) parts.push(`Marked step${input.done.length > 1 ? 's' : ''} ${input.done.join(', ')} done.`);
  if (typeof input.start === 'number') parts.push(`Started step ${input.start}.`);
  return parts.join(' ') || 'Updated the to-do list.';
}

/** The body of one step, by its kind. `onShowChanges` opens the session's Changes view on a file. */
export function ToolDetail({ item, onShowChanges }: { item: ToolEntry; onShowChanges?: (path: string) => void }) {
  const input = item.input ?? {};
  const kind = toolKind(item);
  const path = text(input.file_path) || text(input.notebook_path) || null;
  const raw = (
    <Disclosure summary="Raw data">
      <JsonBlock value={input} maxHeight="max-h-64" />
    </Disclosure>
  );

  if (kind === 'run' && text(input.command)) {
    return (
      <div className="space-y-2">
        {text(input.description) && <p className="text-xs text-zinc-600 dark:text-zinc-400">{text(input.description)}</p>}
        <pre className="overflow-auto whitespace-pre-wrap break-words rounded-md bg-zinc-900 p-3 font-mono text-xs leading-relaxed text-zinc-100 dark:bg-black">
          <span aria-hidden className="select-none text-emerald-400">
            {item.name === 'PowerShell' ? 'PS> ' : '$ '}
          </span>
          {text(input.command)}
        </pre>
        <Output item={item} />
      </div>
    );
  }

  const change = inputHunks(item);
  if (change) {
    return (
      <div className="space-y-2">
        {path && (
          <p className="flex flex-wrap items-center gap-2 text-xs text-zinc-600 dark:text-zinc-400">
            <Mono className="break-all">{path}</Mono>
            {onShowChanges && (
              <button
                type="button"
                onClick={() => onShowChanges(path)}
                className="rounded font-medium text-accent-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500 dark:text-accent-300"
              >
                All changes to this file
              </button>
            )}
          </p>
        )}
        {item.is_error && <Output item={item} />}
        <HunksView hunks={change.hunks} kind={item.name === 'Write' ? 'write' : item.name === 'NotebookEdit' ? 'notebook' : 'edit'} path={path} />
        {change.cut && <p className="text-xs text-zinc-500 dark:text-zinc-400">Long text, cut here. The Changes view shows it in full.</p>}
        {item.is_error && <p className="text-xs text-red-700 dark:text-red-400">This edit was refused: the file did not change.</p>}
        {raw}
      </div>
    );
  }

  if (kind === 'plan') {
    if (Array.isArray(input.items) || Array.isArray(input.todos)) {
      const listed = ((input.items ?? input.todos) as Record<string, unknown>[]).map((i) => ({
        content: text(i?.content) || text(i?.activeForm),
        status: text(i?.status) || 'pending',
      }));
      return (
        <div className="space-y-2">
          <Checklist items={listed} label="To-do list" />
          {raw}
        </div>
      );
    }
    if (item.name === 'mcp__ccd_turn__update_plan') return <p className="text-sm text-zinc-700 dark:text-zinc-300">{planText(input)}</p>;
    if (text(input.recap)) {
      return (
        <div className="space-y-1 text-sm text-zinc-800 dark:text-zinc-200">
          <p className="whitespace-pre-wrap">{text(input.recap)}</p>
          {text(input.ask) && <p className="text-zinc-600 dark:text-zinc-400">Asked: {text(input.ask)}</p>}
        </div>
      );
    }
    if (text(input.title)) {
      return (
        <p className="text-sm text-zinc-800 dark:text-zinc-200">
          <span className="font-medium">{text(input.title)}</span>
          {text(input.summary) && <span className="text-zinc-600 dark:text-zinc-400"> · {text(input.summary)}</span>}
        </p>
      );
    }
  }

  if (kind === 'helper') {
    return (
      <div className="space-y-2">
        {text(input.prompt) && (
          <Labelled label="What it was asked">
            <CodeBlock maxHeight="max-h-48">{text(input.prompt)}</CodeBlock>
          </Labelled>
        )}
        <Output item={item} label="What it reported" />
      </div>
    );
  }

  if (kind === 'read' && path) {
    const from = typeof input.offset === 'number' ? input.offset : null;
    const count = typeof input.limit === 'number' ? input.limit : null;
    return (
      <div className="space-y-2">
        <p className="text-xs text-zinc-600 dark:text-zinc-400">
          <Mono className="break-all">{path}</Mono>
          {from !== null && <span> · from line {from}</span>}
          {count !== null && <span> · {count} lines</span>}
        </p>
        <Disclosure summary="What it read">
          <Output item={item} label="Content" />
        </Disclosure>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <Labelled label="Input">
        <JsonBlock value={input} maxHeight="max-h-64" />
      </Labelled>
      <Output item={item} />
    </div>
  );
}
