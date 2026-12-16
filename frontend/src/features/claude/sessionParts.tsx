// Small pieces shared by the personal coding agent pages: status and source badges, the session's agent (its
// own name, e.g. "Nova"), lines changed, the place a session works in, what a working session is doing now and
// for how long. These sessions run in Claude Code itself; Atelier only shows them (and can send a message).

import type { ClaudeSession, ClaudeSessionActivity } from '../../api/types';
import { Badge } from '../../components/ui';
import { cx } from '../../lib/cx';
import { parseTs } from '../../lib/format';
import { useNow } from '../../lib/hooks';
import { avatarBg } from '../workspace/agentAvatar';

/** Said when a session has no agent name (an older platform): never "Claude Code". */
export const UNNAMED_AGENT = 'Agent';

/** The session's agent: its own name (picked once per session, or chosen by the owner). */
export function sessionAgent(session: Pick<ClaudeSession, 'agent'>): string {
  const name = (session.agent ?? '').replace(/\s+/g, ' ').trim();
  return name || UNNAMED_AGENT;
}

/** A session's agent: a coloured initial and its name. */
export function AgentChip({ name, size = 'sm', className }: { name: string; size?: 'sm' | 'md'; className?: string }) {
  const initial = name.trim().charAt(0).toUpperCase() || '?';
  return (
    <span
      title={`Agent of this session: ${name}`}
      className={cx(
        'inline-flex min-w-0 shrink-0 items-center rounded-full bg-zinc-100 font-medium text-zinc-800 dark:bg-zinc-800 dark:text-zinc-100',
        size === 'md' ? 'gap-1.5 py-0.5 pl-0.5 pr-2.5 text-sm' : 'gap-1 py-px pl-px pr-2 text-xs',
        className,
      )}
    >
      <span
        aria-hidden
        className={cx(
          'inline-flex shrink-0 items-center justify-center rounded-full font-semibold text-white',
          size === 'md' ? 'h-6 w-6 text-xs' : 'h-4 w-4 text-[0.6rem]',
          avatarBg(name.toLowerCase()),
        )}
      >
        {initial}
      </span>
      <span className="min-w-0 truncate">{name}</span>
    </span>
  );
}

export function SessionStatusBadge({ status }: { status: ClaudeSession['status'] }) {
  return status === 'working' ? (
    <Badge tone="green" dot title="Active in the last 2 minutes">
      Working
    </Badge>
  ) : (
    <Badge tone="gray" dot>
      Idle
    </Badge>
  );
}

const SOURCE: Record<ClaudeSession['source'], { label: string; hint: string } | null> = {
  desktop: { label: 'App', hint: 'Started in the Claude app' },
  terminal: { label: 'Terminal', hint: 'Started with claude in a terminal' },
  other: null,
};

export function SourceBadge({ source }: { source: ClaudeSession['source'] }) {
  const info = SOURCE[source];
  if (!info) return null;
  return (
    <Badge tone="slate" title={info.hint}>
      {info.label}
    </Badge>
  );
}

/** The last part of a folder path ("C:\\code\\shop" → "shop"). */
export function folderName(folder: string | null | undefined): string | null {
  if (!folder) return null;
  return folder.split(/[\\/]+/).filter(Boolean).at(-1) ?? folder;
}

/** The Atelier project the session belongs to, else the folder it works in. */
export function sessionPlace(session: Pick<ClaudeSession, 'project_name' | 'folder'>): string | null {
  return session.project_name || folderName(session.folder);
}

/** "+12 −3" when Claude Code reported the lines it changed. */
export function LinesChanged({ added, removed }: { added: number | null; removed: number | null }) {
  if (added === null && removed === null) return null;
  return (
    <span className="whitespace-nowrap tabular-nums" title="Lines added and removed">
      <span className="text-emerald-700 dark:text-emerald-400">+{added ?? 0}</span>{' '}
      <span className="text-red-700 dark:text-red-400">−{removed ?? 0}</span>
    </span>
  );
}

/** What a working session is doing now: "Now: Ran pytest -q", "Thinking…", "Answered: …". Under a "Now" heading,
 * `withNow: false` leaves out the repeated "Now:". */
export function activityText(activity: ClaudeSessionActivity, { withNow = true }: { withNow?: boolean } = {}): string {
  const text = activity.text.replace(/\s+/g, ' ').trim();
  if (activity.state === 'thinking') return 'Thinking…';
  if (activity.state === 'answered') return text ? `Answered: ${text}` : 'Answered';
  if (!text) return 'Working…';
  return withNow ? `Now: ${text}` : text;
}

/** What a working session's agent is doing, for the "Now" panel: "Nova is running: Ran pytest -q", "Nova is
 * thinking…", "Nova answered: …". */
export function nowText(agent: string, activity: ClaudeSessionActivity | null): string {
  const text = activity ? activity.text.replace(/\s+/g, ' ').trim() : '';
  if (activity?.state === 'thinking') return `${agent} is thinking…`;
  if (activity?.state === 'answered') return text ? `${agent} answered: ${text}` : `${agent} answered`;
  return text ? `${agent} is running: ${text}` : `${agent} is working…`;
}

/** "12 s", "3 min 05 s", "1 h 04 min": time spent on the current activity. */
export function formatElapsed(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s} s`;
  const minutes = Math.floor(s / 60);
  if (minutes < 60) return `${minutes} min ${String(s % 60).padStart(2, '0')} s`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`;
}

/** Time since `since`, ticking every second (its own clock: the rest of the page does not re-render). */
export function LiveTimer({ since, className }: { since: string | null; className?: string }) {
  const now = useNow(1000, !!since);
  const start = parseTs(since);
  if (!start) return null;
  return (
    <span className={className ?? 'shrink-0 tabular-nums text-xs text-zinc-500 dark:text-zinc-400'} title="Time on this activity">
      {formatElapsed((now - start.getTime()) / 1000)}
    </span>
  );
}

/** A pulsing green dot: this session is working right now. */
export function LiveDot() {
  return (
    <span className="relative inline-flex h-2 w-2 shrink-0" aria-hidden>
      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
      <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
    </span>
  );
}
