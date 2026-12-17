// A project's coding agent sessions, on its page: the ones working now first, then the newest, each with what it is
// about, its agent, when it last moved and the lines it changed. Live through the sessions' real-time link.

import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, SquareTerminal } from 'lucide-react';
import { listClaudeSessions } from '../../api/endpoints';
import { qk } from '../../api/keys';
import type { ClaudeSessionListParams } from '../../api/types';
import { Card, CardBody, CardHeader, Spinner } from '../../components/ui';
import { useAgentNames } from '../../lib/agentName';
import { formatRelative } from '../../lib/format';
import { useNow } from '../../lib/hooks';
import { AgentChip, LinesChanged, LiveDot, activityText, sessionAgent } from './sessionParts';
import { liveInterval, useSessionStreamConnected } from './sessionStream';

const SHOWN = 6;

export function ProjectSessions({ projectId }: { projectId: string }) {
  const names = useAgentNames();
  const streamLive = useSessionStreamConnected();
  const params: ClaudeSessionListParams = { project_id: projectId, limit: SHOWN };
  const sessions = useQuery({
    queryKey: qk.claudeSessionList(params),
    queryFn: () => listClaudeSessions(params),
    refetchInterval: liveInterval(15_000, streamLive),
  });
  const now = useNow(15_000);
  const data = sessions.data;
  // Nothing to show (no session here, no sessions folder, or the list cannot be read): no card on the project page.
  if ((data && (!data.available || data.total === 0)) || (sessions.isError && !data)) return null;
  const working = data?.items.filter((s) => s.status === 'working').length ?? 0;

  return (
    <Card>
      <CardHeader
        title={`${names.section} in this project`}
        icon={<SquareTerminal className="h-4 w-4" />}
        description={
          data ? `${data.total} session${data.total === 1 ? '' : 's'}${working ? ` · ${working} working now` : ''}` : undefined
        }
      />
      {sessions.isPending ? (
        <CardBody>
          <Spinner label="Loading the sessions" />
        </CardBody>
      ) : !data ? null : (
        <>
          <ul aria-label={`${names.section} sessions in this project`} className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {data.items.map((session) => (
              <li key={session.id}>
                <Link
                  to={`/coding-agent/${encodeURIComponent(session.id)}`}
                  className="flex items-center gap-3 px-4 py-2.5 hover:bg-zinc-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-500 dark:hover:bg-zinc-800/50"
                >
                  <AgentChip name={sessionAgent(session)} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      {session.status === 'working' && <LiveDot />}
                      <span className="truncate text-sm font-medium text-zinc-900 dark:text-zinc-100">{session.title || 'Session without a title'}</span>
                    </span>
                    <span className="block truncate text-xs text-zinc-500 dark:text-zinc-400">
                      {session.status === 'working' && session.activity
                        ? activityText(session.activity)
                        : `Last activity ${formatRelative(session.updated_at, now)}`}
                    </span>
                  </span>
                  <span className="shrink-0 text-xs">
                    <LinesChanged added={session.lines_added} removed={session.lines_removed} />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
          {data.total > data.items.length && (
            <CardBody className="border-t border-zinc-100 dark:border-zinc-800">
              <Link
                to={`/coding-agent?project=${encodeURIComponent(projectId)}`}
                className="inline-flex items-center gap-1 text-sm font-medium text-accent-700 hover:underline dark:text-accent-300"
              >
                All {data.total} sessions <ArrowRight className="h-3.5 w-3.5" aria-hidden />
              </Link>
            </CardBody>
          )}
        </>
      )}
    </Card>
  );
}
