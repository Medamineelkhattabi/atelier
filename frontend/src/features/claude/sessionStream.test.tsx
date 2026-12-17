import { act, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BATCH_MS, SAFETY_NET_MS, liveInterval, useSessionStream, useSessionStreamConnected } from './sessionStream';

class FakeEventSource {
  static last: FakeEventSource | null = null;
  url: string;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  listeners = new Map<string, (event: MessageEvent<string>) => void>();
  closed = false;
  readyState = 0;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.last = this;
  }
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void) {
    this.listeners.set(type, listener);
  }
  close() {
    this.closed = true;
  }
  send(data: unknown) {
    this.listeners.get('session')?.({ data: JSON.stringify(data) } as MessageEvent<string>);
  }
}

function Probe() {
  useSessionStream();
  const live = useSessionStreamConnected();
  return <p>{live ? 'live' : 'not live'}</p>;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the real-time link to Claude Code', () => {
  it('refreshes the session that changed, at once, and the lists shortly after', () => {
    vi.useFakeTimers();
    vi.stubGlobal('EventSource', FakeEventSource);
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const view = render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    );
    const source = FakeEventSource.last!;
    expect(source.url).toBe('/api/claude-sessions/stream');
    act(() => source.onopen?.());
    expect(view.getByText('live')).toBeInTheDocument();

    act(() => {
      source.send({ session_id: 's1', size: 10, new: false });
      source.send({ session_id: 's1', size: 20, new: false }); // a burst: one refresh
    });
    act(() => vi.advanceTimersByTime(BATCH_MS));
    const keys = invalidate.mock.calls.map(([filters]) => JSON.stringify(filters?.queryKey));
    expect(keys).toEqual([
      JSON.stringify(['claude-sessions', 'detail', 's1']),
      JSON.stringify(['claude-sessions', 'graph', 's1']),
      JSON.stringify(['claude-sessions', 'changes', 's1']),
      JSON.stringify(['claude-sessions', 'messages', 's1']),
    ]);
    act(() => vi.advanceTimersByTime(300));
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey?.[1])).toContain('list');

    act(() => source.onerror?.());
    expect(view.getByText('not live')).toBeInTheDocument();
    view.unmount();
    expect(source.closed).toBe(true);
  });

  it('catches up after a drop and opens a new link when the browser gives up', () => {
    vi.useFakeTimers();
    vi.stubGlobal('EventSource', FakeEventSource);
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const view = render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    );
    const first = FakeEventSource.last!;
    act(() => first.onopen?.());
    expect(invalidate).not.toHaveBeenCalled(); // the first opening has nothing to catch up
    first.readyState = 2; // an error answer: the browser will not retry
    act(() => first.onerror?.());
    act(() => vi.advanceTimersByTime(1_000));
    const second = FakeEventSource.last!;
    expect(second).not.toBe(first);
    act(() => second.onopen?.());
    expect(invalidate.mock.calls.map(([filters]) => JSON.stringify(filters?.queryKey))).toEqual([JSON.stringify(['claude-sessions'])]);
    view.unmount();
    expect(second.closed).toBe(true);
  });

  it('keeps the periodic check only as a safety net while the link is up', () => {
    expect(liveInterval(3_000, false)).toBe(3_000);
    expect(liveInterval(3_000, true)).toBe(SAFETY_NET_MS);
    expect(liveInterval(false, true)).toBe(false);
  });
});
