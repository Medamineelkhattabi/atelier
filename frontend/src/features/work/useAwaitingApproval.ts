// Tasks waiting for the owner's approval, whether the task itself asks or one of its steps does (the task then
// still says "running"). Read from the pending approvals, shared with the approval badge and refreshed live.

import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { listApprovals } from '../../api/endpoints';
import { qk } from '../../api/keys';

/** Ids of the tasks (root runs) with at least one approval waiting for the owner. */
export function useTasksAwaitingApproval(): ReadonlySet<string> {
  const pending = useQuery({ queryKey: qk.approvalList('pending'), queryFn: () => listApprovals('pending') });
  return useMemo(() => new Set((pending.data?.items ?? []).map((a) => a.root_run_id)), [pending.data]);
}
