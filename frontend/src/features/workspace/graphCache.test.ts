import { describe, expect, it } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { qk } from '../../api/keys';
import { invalidateTaskGraph } from './graphCache';

describe('invalidateTaskGraph', () => {
  it("marks the task's map stale under the task's id and under a step's id, and no other task's map", async () => {
    const client = new QueryClient();
    client.setQueryData(qk.executionGraph('root1'), { root_run_id: 'root1' });
    client.setQueryData(qk.executionGraph('run-d'), { root_run_id: 'root1' }); // opened from a step's link
    client.setQueryData(qk.executionGraph('other'), { root_run_id: 'other' });
    client.setQueryData(qk.run('root1'), { run: { id: 'root1' } });

    await invalidateTaskGraph(client, 'root1');

    const stale = (key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated;
    expect(stale(qk.executionGraph('root1'))).toBe(true);
    expect(stale(qk.executionGraph('run-d'))).toBe(true);
    expect(stale(qk.executionGraph('other'))).toBe(false);
    expect(stale(qk.run('root1'))).toBe(false);
  });
});
