// Real-time link between Claude Code and Atelier: one live connection (GET /api/claude-sessions/stream) tells the
// interface the moment a session file changes, and the sessions on screen refresh at once. While it is connected,
// the pages' own periodic checks slow down to a safety net (see `useSessionStreamConnected`).

import { useEffect, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';

/** How long changes are gathered before a refresh: Claude Code may write several lines in a burst. */
export const BATCH_MS = 60;
const LIST_BATCH_MS = 300;
const CLOSED = 2; // EventSource.CLOSED: the browser will not retry
/** The periodic check while the live connection is up: only a safety net. */
export const SAFETY_NET_MS = 30_000;

let connected = false;
const listeners = new Set<() => void>();

function setConnected(value: boolean) {
  if (connected === value) return;
  connected = value;
  listeners.forEach((listener) => listener());
}

/** True while the live connection is open. */
export function useSessionStreamConnected(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => connected,
    () => false,
  );
}

/** A page's refresh interval: its own while the live connection is down, the safety net while it is up. */
export function liveInterval(own: number | false, live: boolean): number | false {
  if (own === false) return false;
  return live ? Math.max(own, SAFETY_NET_MS) : own;
}

/** Opens the live connection (mounted once, in the layout) and refreshes the sessions that change. */
export function useSessionStream(enabled = true) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!enabled || typeof EventSource === 'undefined') return;
    const waiting = new Map<string, number>();
    let listTimer: number | null = null;
    let source: EventSource | null = null;
    let reopenTimer: number | null = null;
    let lost = false; // the link dropped since it last worked: changes may have been missed
    let delay = 1_000;
    let stopped = false;

    const refresh = (sessionId: string) => {
      if (!waiting.has(sessionId)) {
        waiting.set(
          sessionId,
          window.setTimeout(() => {
            waiting.delete(sessionId);
            for (const part of ['detail', 'graph', 'changes', 'messages']) {
              void queryClient.invalidateQueries({ queryKey: ['claude-sessions', part, sessionId], exact: true });
            }
          }, BATCH_MS),
        );
      }
      if (listTimer === null) {
        listTimer = window.setTimeout(() => {
          listTimer = null;
          void queryClient.invalidateQueries({ queryKey: ['claude-sessions', 'list'] });
          void queryClient.invalidateQueries({ queryKey: ['claude-sessions', 'pages'] });
        }, LIST_BATCH_MS);
      }
    };

    const open = () => {
      const current = new EventSource('/api/claude-sessions/stream');
      source = current;
      current.onopen = () => {
        setConnected(true);
        delay = 1_000;
        // Back after a drop: whatever changed meanwhile sent no note, so every session on screen reads again.
        if (lost) void queryClient.invalidateQueries({ queryKey: ['claude-sessions'] });
        lost = false;
      };
      current.onerror = () => {
        setConnected(false);
        lost = true;
        // The browser retries by itself after a dropped connection (the server asks for 1 s), but gives up for good
        // after an error answer (a restart behind a proxy): then open a new one, waiting longer each time.
        if (current.readyState === CLOSED && !stopped && reopenTimer === null) {
          reopenTimer = window.setTimeout(() => {
            reopenTimer = null;
            if (!stopped) open();
          }, delay);
          delay = Math.min(delay * 2, 30_000);
        }
      };
      current.addEventListener('session', (event) => {
        try {
          const note = JSON.parse((event as MessageEvent<string>).data) as { session_id?: string };
          if (note.session_id) refresh(String(note.session_id));
        } catch {
          // not a note this page understands
        }
      });
    };
    open();
    return () => {
      stopped = true;
      source?.close();
      if (reopenTimer !== null) window.clearTimeout(reopenTimer);
      setConnected(false);
      waiting.forEach((timer) => window.clearTimeout(timer));
      if (listTimer !== null) window.clearTimeout(listTimer);
    };
  }, [enabled, queryClient]);
}
