// A task's map is cached under the run id its page was opened with: the task's own id, or one of its steps' ids
// (a link to a step opens the whole task). An action on the task (continue, stop) refreshes it under either.

import type { QueryClient } from '@tanstack/react-query';
import { qk } from '../../api/keys';
import type { ExecutionGraph } from '../../api/types';

/** Marks the map of the task `rootRunId` stale, whichever run id it is cached under. */
export function invalidateTaskGraph(queryClient: QueryClient, rootRunId: string): Promise<void> {
  return queryClient.invalidateQueries({
    queryKey: [...qk.workspace, 'graph'],
    predicate: (query) => query.queryKey[2] === rootRunId || (query.state.data as ExecutionGraph | undefined)?.root_run_id === rootRunId,
  });
}
