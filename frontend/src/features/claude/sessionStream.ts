// Real-time link between Claude Code and Atelier: one live connection (GET /api/claude-sessions/stream) tells the
// interface the moment a session file changes, and the sessions on screen refresh at once. While it is connected,
// the pages' own periodic checks slow down to a safety net (see `useSessionStreamConnected`).

import { useEffect, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';

/** How long changes are gathered before a refresh: Claude Code may write several lines in a burst. */
export const BATCH_MS = 60;
const LIST_BATCH_MS = 300;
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
    const source = new EventSource('/api/claude-sessions/stream');
    const waiting = new Map<string, number>();
    let listTimer: number | null = null;

    const refresh = (sessionId: string) => {
      if (!waiting.has(sessionId)) {
        waiting.set(
          sessionId,
          window.setTimeout(() => {
            waiting.delete(sessionId);
            for (const part of ['detail', 'graph', 'messages']) {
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

    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false); // the browser reconnects by itself (the server asks for 1 s)
    source.addEventListener('session', (event) => {
      try {
        const note = JSON.parse((event as MessageEvent<string>).data) as { session_id?: string };
        if (note.session_id) refresh(String(note.session_id));
      } catch {
        // not a note this page understands
      }
    });
    return () => {
      source.close();
      setConnected(false);
      waiting.forEach((timer) => window.clearTimeout(timer));
      if (listTimer !== null) window.clearTimeout(listTimer);
    };
  }, [enabled, queryClient]);
}
