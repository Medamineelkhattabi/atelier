// The detailed map with its details panel: the canvas, and the inspector of the selected box beside it (a drawer
// on small screens). Used by the Live Workspace (a task) and, read-only, by a coding agent session.

import { useCallback, useEffect, useId, useMemo, useRef } from 'react';
import type { ExecutionGraph, RunDetailResponse, RunEvent } from '../../api/types';
import { cx } from '../../lib/cx';
import { SessionCanvas } from '../claude/SessionCanvas';
import { NodeInspector } from './NodeInspector';
import { OrchestrationCanvas, type MapSource } from './OrchestrationCanvas';
import type { Names } from './steps';

export function MapView({
  graph,
  run,
  events,
  selected,
  onSelectedChange,
  agentNames,
  onDecided,
  source = 'task',
  liveId = null,
  sessionRunsIn,
}: {
  graph: ExecutionGraph;
  run?: RunDetailResponse;
  events?: RunEvent[];
  selected: string | null;
  onSelectedChange: (id: string | null) => void;
  agentNames?: Names;
  onDecided?: () => void;
  /** 'session': a coding agent session, shown read-only (no run details, no actions, no team links). */
  source?: MapSource;
  /** The box happening right now: drawn live and kept in view while the owner has not moved the map. */
  liveId?: string | null;
  /** A session only: what it runs in, as the owner calls it (for the read-only note of its details). */
  sessionRunsIn?: string;
}) {
  const inspectorRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<string | null>(null);
  const headingId = useId();
  const names = useMemo(() => Object.fromEntries(Object.entries(agentNames ?? {}).map(([id, v]) => [id, v.name ?? id])), [agentNames]);
  const select = useCallback(
    (id: string) => {
      returnFocus.current = id;
      onSelectedChange(id);
      // Like a drawer: the inspector takes the focus; Escape gives it back to the node.
      window.setTimeout(() => inspectorRef.current?.focus(), 0);
    },
    [onSelectedChange],
  );
  const close = useCallback(() => {
    onSelectedChange(null);
    const id = returnFocus.current;
    if (!id) return;
    window.setTimeout(() => {
      const node = [...document.querySelectorAll<HTMLElement | SVGElement>('[data-node-id]')].find((el) => el.getAttribute('data-node-id') === id);
      node?.focus({ preventScroll: true });
    }, 0);
  }, [onSelectedChange]);
  useEffect(() => {
    if (!selected) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || document.querySelector('[aria-modal="true"]')) return;
      close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected, close]);

  return (
    <div className={cx('grid gap-4', selected && 'xl:grid-cols-[minmax(0,1fr)_24rem]')}>
      <div className="min-w-0 space-y-2">
        <div className="h-[55vh] min-h-[320px] lg:h-[calc(100vh-20rem)] lg:min-h-[460px]">
          {source === 'session' ? (
            <SessionCanvas graph={graph} selectedId={selected} onSelect={select} liveId={liveId} />
          ) : (
            <OrchestrationCanvas graph={graph} selectedId={selected} onSelect={select} agentNames={names} source={source} liveId={liveId} />
          )}
        </div>
        <p className="text-xs text-zinc-500 dark:text-zinc-400">{selected ? 'Escape closes the details.' : 'Select a box to see its details.'}</p>
      </div>
      {selected && (
        <aside
          ref={inspectorRef}
          aria-labelledby={headingId}
          tabIndex={-1}
          className="fixed inset-x-0 bottom-0 z-40 flex max-h-[75vh] flex-col rounded-t-xl border-t border-zinc-200 bg-white shadow-2xl focus:outline-none dark:border-zinc-800 dark:bg-zinc-900 xl:static xl:z-auto xl:h-[calc(100vh-20rem)] xl:max-h-none xl:min-h-[460px] xl:rounded-lg xl:border xl:shadow-sm"
        >
          <NodeInspector
            graph={graph}
            nodeId={selected}
            run={run}
            events={events}
            onSelect={select}
            onClose={close}
            headingId={headingId}
            onApprovalDecided={onDecided}
            source={source}
            sessionRunsIn={sessionRunsIn}
          />
        </aside>
      )}
    </div>
  );
}
