// Live feed of all new events (GET /api/stream, no replay). It does not render events:
// it only tells TanStack Query which cached lists are now stale (approval badge, dashboard,
// history, Agent Workspace executions, project stats). Invalidations are coalesced (one per second at
// most); the projects, costly to list, are refreshed only when a task itself starts, ends or continues.

import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { GLOBAL_STREAM_URL } from '../../api/endpoints';
import { qk } from '../../api/keys';
import type { RunEvent } from '../../api/types';

export type GlobalStreamState = 'connecting' | 'open' | 'reconnecting' | 'closed' | 'unsupported';

const FLUSH_MS = 1000;
const RUN_LIFECYCLE = new Set([
  'run.queued',
  'run.started',
  'run.resumed',
  'run.status',
  'run.completed',
  'run.failed',
  'run.cancelled',
  'run.interrupted',
]);

/** A task's own lifecycle events that change its project's counters ("N tasks · M in progress"). */
const PROJECT_COUNTERS = new Set(['run.queued', 'run.resumed', 'run.completed', 'run.failed', 'run.cancelled', 'run.interrupted']);

/** True for an event that changes a project's counters: a task (not one of its steps) starts, ends or continues.
 *  Steps start and end all the time while a team works; the project list is not read again for each of them. */
export function changesProjects(event: Pick<RunEvent, 'type' | 'run_id' | 'root_run_id'>): boolean {
  return PROJECT_COUNTERS.has(event.type) && event.run_id === event.root_run_id;
}

/** Events that change an execution summary (tasks counts, paused, status). */
export function changesExecutions(type: string): boolean {
  return (
    RUN_LIFECYCLE.has(type) ||
    type.startsWith('plan.') ||
    type.startsWith('task.') ||
    type === 'handoff' ||
    type === 'run.paused' ||
    type === 'run.unpaused' ||
    type.startsWith('delegation.') ||
    type.startsWith('team.')
  );
}

export function useGlobalStream(): GlobalStreamState {
  const queryClient = useQueryClient();
  const [state, setState] = useState<GlobalStreamState>('connecting');

  useEffect(() => {
    if (typeof EventSource === 'undefined') {
      setState('unsupported');
      return;
    }
    let approvals = false;
    let runs = false;
    let executions = false;
    let projects = false;
    let timer: number | null = null;

    const flush = () => {
      timer = null;
      if (approvals) {
        void queryClient.invalidateQueries({ queryKey: qk.approvals });
      }
      if (runs) {
        void queryClient.invalidateQueries({ queryKey: [...qk.runs, 'list'] });
        void queryClient.invalidateQueries({ queryKey: qk.agents });
      }
      if (projects) {
        // The project list, and each project's own entry (its page reads "N tasks · M in progress" from it).
        void queryClient.invalidateQueries({ queryKey: [...qk.projects, 'list'] });
        void queryClient.invalidateQueries({ queryKey: [...qk.projects, 'detail'] });
      }
      if (executions || approvals) {
        void queryClient.invalidateQueries({ queryKey: qk.executions });
      }
      if (approvals || runs) void queryClient.invalidateQueries({ queryKey: qk.dashboard });
      approvals = false;
      runs = false;
      executions = false;
      projects = false;
    };

    const source = new EventSource(GLOBAL_STREAM_URL, { withCredentials: true });
    source.onopen = () => setState('open');
    source.onerror = () => setState(source.readyState === EventSource.CLOSED ? 'closed' : 'reconnecting');
    source.onmessage = (message: MessageEvent<string>) => {
      let event: RunEvent;
      try {
        event = JSON.parse(message.data) as RunEvent;
      } catch {
        return;
      }
      if (event.type.startsWith('approval.')) approvals = true;
      if (RUN_LIFECYCLE.has(event.type)) runs = true;
      if (changesProjects(event)) projects = true;
      if (changesExecutions(event.type)) executions = true;
      if ((approvals || runs || executions || projects) && timer === null) timer = window.setTimeout(flush, FLUSH_MS);
    };
    return () => {
      source.close();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [queryClient]);

  return state;
}
