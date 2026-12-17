import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MockEventSource, event } from '../../test/utils';
import { changesProjects, useGlobalStream } from './useGlobalStream';

function listen() {
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  renderHook(() => useGlobalStream(), { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
  const source = MockEventSource.find('/api/stream')!;
  act(() => source.open());
  const invalidated = () => invalidate.mock.calls.map(([filters]) => JSON.stringify(filters?.queryKey));
  return { source, invalidated };
}

beforeEach(() => MockEventSource.install());

describe('useGlobalStream', () => {
  it("refreshes the project list and every project's own entry when a task starts or ends", async () => {
    const { source, invalidated } = listen();
    act(() => source.emit(event('run.completed', 'runtime', {}, { run_id: 'root1', root_run_id: 'root1' })));
    await vi.waitFor(() => expect(invalidated()).toContain('["projects","list"]'), { timeout: 3000 });
    expect(invalidated()).toContain('["projects","detail"]');
    expect(invalidated()).toContain('["runs","list"]');
  });

  it('does not list the projects again for each step of a team at work', async () => {
    const { source, invalidated } = listen();
    act(() => {
      source.emit(event('run.queued', 'runtime', {}, { run_id: 'step1', root_run_id: 'root1' }));
      source.emit(event('run.started', 'runtime', {}, { run_id: 'step1', root_run_id: 'root1' }));
      source.emit(event('run.started', 'runtime', {}, { run_id: 'root1', root_run_id: 'root1' }));
    });
    await vi.waitFor(() => expect(invalidated()).toContain('["runs","list"]'), { timeout: 3000 });
    expect(invalidated().filter((key) => key.startsWith('["projects"'))).toEqual([]);
  });
});

describe('changesProjects', () => {
  it("is true only for a task's own start, end or continuation", () => {
    const own = (type: string) => ({ type, run_id: 'root1', root_run_id: 'root1' });
    for (const type of ['run.queued', 'run.resumed', 'run.completed', 'run.failed', 'run.cancelled', 'run.interrupted']) expect(changesProjects(own(type))).toBe(true);
    for (const type of ['run.started', 'run.status', 'task.started', 'approval.requested']) expect(changesProjects(own(type))).toBe(false);
    expect(changesProjects({ type: 'run.completed', run_id: 'step1', root_run_id: 'root1' })).toBe(false);
  });
});
