import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { RunEvent } from '../../api/types';
import { MockEventSource, mockFetch, type RecordedCall } from '../../test/utils';
import { useRunEvents } from './useRunEvents';

const stored = (id: number): RunEvent => ({ id, run_id: 'root1', root_run_id: 'root1', seq: id, ts: '2026-11-11T10:00:00+00:00', type: 'agent.message', source: 'agent', data: {} });

/** GET /events as the server answers it: pages of 2, `has_more` until the last one. */
function pagedHistory(total: number) {
  return mockFetch({
    'GET /api/runs/root1/events': (call: RecordedCall) => {
      const after = Number(call.query.after ?? 0);
      const events = Array.from({ length: total }, (_, i) => stored(i + 1)).filter((e) => e.id > after).slice(0, 2);
      return { body: { events, has_more: after + events.length < total } };
    },
  });
}

beforeEach(() => MockEventSource.install());

describe('useRunEvents', () => {
  it('reads a long history page after page, to its end', async () => {
    const { calls } = pagedHistory(5);
    const { result } = renderHook(() => useRunEvents('root1', false));
    await vi.waitFor(() => expect(result.current.events.map((e) => e.id)).toEqual([1, 2, 3, 4, 5]));
    expect(calls.map((c) => c.query.after)).toEqual([undefined, '2', '4']);
    await vi.waitFor(() => expect(result.current.connection).toBe('idle'));
  });

  it('reads every remaining page when the live stream is refused', async () => {
    const { calls } = pagedHistory(3);
    const { result } = renderHook(() => useRunEvents('root1', true));
    const source = MockEventSource.find('/api/runs/root1/stream')!;
    act(() => {
      source.close();
      source.onerror?.(new Event('error'));
    });
    await vi.waitFor(() => expect(result.current.events.map((e) => e.id)).toEqual([1, 2, 3]));
    expect(calls).toHaveLength(2);
    expect(result.current.connection).toBe('closed');
  });
});
