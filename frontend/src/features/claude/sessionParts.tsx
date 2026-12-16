// Small pieces shared by the Claude Code pages: status and source badges, lines changed, the
// place a session works in. These sessions run in Claude Code itself; Atelier only shows them.

import type { ClaudeSession } from '../../api/types';
import { Badge } from '../../components/ui';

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
