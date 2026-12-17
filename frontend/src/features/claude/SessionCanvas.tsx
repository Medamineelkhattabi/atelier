// The detailed map of a coding agent session, drawn for sessions: a session card, then the owner's requests from left
// to right joined by curved connectors; under each request the chain of what its agent did (one card per action,
// coloured by kind, with its file or command, its status and how long it took), then the answer it gave; the latest
// answer at the end. The action happening right now glows and its connector flows. Pan, zoom, fit, follow the live
// work, a legend and a mini-map. Read-only: selecting a card opens its details beside the map.

import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import {
  Ban,
  Bot,
  Check,
  Crosshair,
  FileText,
  Flag,
  Globe,
  Info,
  ListChecks,
  Loader2,
  Maximize2,
  MessageSquareText,
  Minus,
  Pencil,
  Plug,
  Plus,
  Search,
  SquareTerminal,
  Wrench,
  X,
} from 'lucide-react';
import type { ExecutionGraph, GraphNode, RootGraphNode, TaskGraphNode } from '../../api/types';
import { cx } from '../../lib/cx';
import { formatDuration, formatTime, formatTokens } from '../../lib/format';
import { nodeStatus, requestNumber } from '../workspace/graphText';
import { AgentChip } from './sessionParts';

// ------------------------------------------------------------------ kinds of work

export type ActionKind = 'read' | 'edit' | 'run' | 'search' | 'web' | 'plan' | 'helper' | 'tool' | 'other';

interface KindStyle {
  label: string;
  icon: typeof FileText;
  /** Icon tile (background and colour). */
  tile: string;
  /** Left edge of the card and the work-mix bar. */
  bar: string;
}

export const KINDS: Record<ActionKind, KindStyle> = {
  read: { label: 'Read', icon: FileText, tile: 'bg-sky-50 text-sky-600 dark:bg-sky-500/15 dark:text-sky-300', bar: 'bg-sky-400' },
  edit: { label: 'Edit', icon: Pencil, tile: 'bg-amber-50 text-amber-600 dark:bg-amber-500/15 dark:text-amber-300', bar: 'bg-amber-400' },
  run: { label: 'Command', icon: SquareTerminal, tile: 'bg-violet-50 text-violet-600 dark:bg-violet-500/15 dark:text-violet-300', bar: 'bg-violet-400' },
  search: { label: 'Search', icon: Search, tile: 'bg-teal-50 text-teal-600 dark:bg-teal-500/15 dark:text-teal-300', bar: 'bg-teal-400' },
  web: { label: 'Web', icon: Globe, tile: 'bg-indigo-50 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-300', bar: 'bg-indigo-400' },
  plan: { label: 'To-do list', icon: ListChecks, tile: 'bg-lime-50 text-lime-700 dark:bg-lime-500/15 dark:text-lime-300', bar: 'bg-lime-400' },
  helper: { label: 'Helper', icon: Bot, tile: 'bg-pink-50 text-pink-600 dark:bg-pink-500/15 dark:text-pink-300', bar: 'bg-pink-400' },
  tool: { label: 'Connected tool', icon: Plug, tile: 'bg-fuchsia-50 text-fuchsia-600 dark:bg-fuchsia-500/15 dark:text-fuchsia-300', bar: 'bg-fuchsia-400' },
  other: { label: 'Other', icon: Wrench, tile: 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300', bar: 'bg-zinc-400' },
};
const KIND_ORDER: ActionKind[] = ['read', 'search', 'edit', 'run', 'web', 'tool', 'helper', 'plan', 'other'];

export const TOOL_KIND: Record<string, ActionKind> = {
  Read: 'read', NotebookRead: 'read', Edit: 'edit', Write: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit', Bash: 'run',
  PowerShell: 'run', BashOutput: 'run', KillShell: 'run', Grep: 'search', Glob: 'search', LS: 'search', WebFetch: 'web',
  WebSearch: 'web', TodoWrite: 'plan', Task: 'helper', Agent: 'helper',
}; // prettier-ignore

type SessionNode = TaskGraphNode & {
  category?: string;
  files?: string[];
  categories?: Record<string, number>;
  files_changed?: string[];
};

/** What kind of work a box is: from the backend's `category`, else from its tool. */
export function actionKind(node: SessionNode): ActionKind {
  if (node.agent_id.startsWith('helper:')) return 'helper';
  if (node.category && node.category in KINDS) return node.category as ActionKind;
  const tool = Object.keys(node.tools_used ?? {})[0] ?? '';
  if (tool.startsWith('mcp__')) return 'tool';
  return TOOL_KIND[tool] ?? 'other';
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function dirName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 1 ? parts.slice(-3, -1).join('/') : '';
}

/** The two lines of an action card: what it worked on, and what kind of work it was. */
export function actionLines(node: SessionNode, kind: ActionKind, agentName: (id: string) => string): { main: string; sub: string; mono: boolean } {
  const title = node.title.trim();
  const files = node.files ?? [];
  const grouped = /^(Read|Searched|Listed|Listed files|Opened|Searched the web) \d+ /.test(title);
  if (kind === 'helper') return { main: title.replace(/^Helper:\s*/, ''), sub: agentName(node.agent_id), mono: false };
  if ((kind === 'read' || kind === 'edit') && files.length > 0) {
    const main = files.length > 1 ? `${files.length} files` : baseName(files[0]!);
    const where = files.length > 1 ? files.map(baseName).slice(0, 4).join(', ') : dirName(files[0]!);
    return { main, sub: `${kind === 'edit' ? 'Edited' : 'Read'}${where ? ` · ${where}` : ''}`, mono: false };
  }
  if (kind === 'run') return { main: title.replace(/^Ran\s+/, ''), sub: 'Command', mono: true };
  if (kind === 'tool') {
    const match = /^Used (.+?)(?: \((.+)\))?$/.exec(title);
    return { main: match?.[1] ?? title, sub: match?.[2] ? `Connected tool · ${match[2]}` : 'Connected tool', mono: false };
  }
  if (kind === 'search' && !grouped) return { main: title.replace(/^(Searched for|Listed)\s+/, ''), sub: 'Search', mono: true };
  if (kind === 'web') return { main: title.replace(/^(Opened|Searched the web for)\s+/, ''), sub: 'Web', mono: false };
  return { main: title, sub: KINDS[kind].label, mono: false };
}

/** Markdown answer as one plain paragraph, for a preview. */
export function plainPreview(text: string | null | undefined): string {
  return (text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_#>|]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// ------------------------------------------------------------------ layout

const PAD = 48;
const CARD_W = 288;
const COL_GAP = 72;
const STEP = CARD_W + COL_GAP;
const HEAD_H = 176;
const ACT_H = 64;
const ACT_GAP = 22;
const ANSWER_H = 112;
const FIRST_ACT_GAP = 40;
const SPINE_Y = PAD + 46;

interface Box {
  id: string;
  /** The node the box shows (an answer box shows its request). */
  nodeId: string;
  role: 'session' | 'request' | 'action' | 'answer' | 'result';
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Link {
  id: string;
  d: string;
  kind: 'spine' | 'chain' | 'answer' | 'result';
  active: boolean;
  failed: boolean;
}

export interface SessionLayout {
  boxes: Box[];
  links: Link[];
  width: number;
  height: number;
  byNode: Map<string, Box>;
  requests: SessionNode[];
  children: Map<string, SessionNode[]>;
}

function order(id: string): number {
  const match = /:(?:t|a|h)(\d+)$/.exec(id);
  return match ? Number(match[1]) : 0;
}

export function layoutSession(graph: ExecutionGraph): SessionLayout {
  const root = graph.nodes.find((n): n is RootGraphNode => n.kind === 'root');
  const result = graph.nodes.find((n) => n.kind === 'result');
  const tasks = graph.nodes.filter((n): n is SessionNode => n.kind === 'task');
  const requests = tasks.filter((n) => n.parent_id === root?.id).sort((a, b) => order(a.id) - order(b.id));
  const children = new Map<string, SessionNode[]>();
  for (const request of requests) {
    const kids = tasks.filter((n) => n.parent_id === request.id);
    // "N earlier actions" (a0) first, then the actions in order, then helpers of older requests.
    kids.sort((a, b) => (a.id.includes(':h') ? 1000 : 0) + order(a.id) - ((b.id.includes(':h') ? 1000 : 0) + order(b.id)));
    children.set(request.id, kids);
  }

  const boxes: Box[] = [];
  const links: Link[] = [];
  const statusOf = new Map(graph.nodes.map((n) => [n.id, n.status as string]));
  const spine = (from: Box, to: Box, kind: Link['kind'], targetId: string) => {
    const x1 = from.x + from.w;
    const x2 = to.x;
    const mid = (x1 + x2) / 2;
    links.push({
      id: `${from.id}->${to.id}`,
      d: `M ${x1} ${SPINE_Y} C ${mid} ${SPINE_Y}, ${mid} ${SPINE_Y}, ${x2 - 6} ${SPINE_Y}`,
      kind,
      active: statusOf.get(targetId) === 'running',
      failed: false,
    });
  };
  const down = (from: Box, to: Box, kind: Link['kind'], targetId: string) => {
    const x = from.x + from.w / 2;
    links.push({
      id: `${from.id}->${to.id}`,
      d: `M ${x} ${from.y + from.h} L ${x} ${to.y - 6}`,
      kind,
      active: statusOf.get(targetId) === 'running',
      failed: statusOf.get(targetId) === 'failed',
    });
  };

  let column = 0;
  let bottom = PAD + HEAD_H;
  let previous: Box | null = null;
  if (root) {
    const box: Box = { id: root.id, nodeId: root.id, role: 'session', x: PAD, y: PAD, w: CARD_W, h: HEAD_H + 40 };
    boxes.push(box);
    previous = box;
    column += 1;
    bottom = Math.max(bottom, box.y + box.h);
  }
  for (const request of requests) {
    const x = PAD + column * STEP;
    const head: Box = { id: request.id, nodeId: request.id, role: 'request', x, y: PAD, w: CARD_W, h: HEAD_H };
    boxes.push(head);
    if (previous) spine(previous, head, 'spine', request.id);
    let above = head;
    let y = PAD + HEAD_H + FIRST_ACT_GAP;
    for (const child of children.get(request.id) ?? []) {
      const box: Box = { id: child.id, nodeId: child.id, role: 'action', x: x + 16, y, w: CARD_W - 32, h: ACT_H };
      boxes.push(box);
      down(above, box, 'chain', child.id);
      above = box;
      y += ACT_H + ACT_GAP;
    }
    if (request.output_preview) {
      const answer: Box = { id: `${request.id}#answer`, nodeId: request.id, role: 'answer', x, y: y + 6, w: CARD_W, h: ANSWER_H };
      boxes.push(answer);
      down(above, answer, 'answer', '');
      y += ANSWER_H + 6;
    }
    bottom = Math.max(bottom, y);
    previous = head;
    column += 1;
  }
  if (result) {
    const box: Box = { id: result.id, nodeId: result.id, role: 'result', x: PAD + column * STEP, y: PAD, w: CARD_W, h: HEAD_H };
    boxes.push(box);
    // Green once the latest answer is there; a plain line while the session still works on it.
    if (previous) spine(previous, box, result.status === 'completed' ? 'result' : 'spine', result.id);
    column += 1;
  }
  const width = PAD * 2 + Math.max(1, column) * STEP - COL_GAP;
  const height = bottom + PAD;
  const byNode = new Map<string, Box>();
  for (const box of boxes) if (box.role !== 'answer') byNode.set(box.nodeId, box);
  return { boxes, links, width, height, byNode, requests, children };
}

// ------------------------------------------------------------------ view

interface View {
  x: number;
  y: number;
  k: number;
}

const MIN_ZOOM = 0.2;
const MAX_ZOOM = 1.6;
const FOLLOW_ZOOM = 0.75;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function fitView(layout: Pick<SessionLayout, 'width' | 'height'>, w: number, h: number): View {
  if (!w || !h) return { x: 0, y: 0, k: 1 };
  const k = clamp(Math.min(w / layout.width, h / layout.height, 1), MIN_ZOOM, MAX_ZOOM);
  const cw = layout.width * k;
  const ch = layout.height * k;
  return { k, x: cw > w ? 0 : (w - cw) / 2, y: ch > h ? 0 : (h - ch) / 2 };
}

// ------------------------------------------------------------------ component

export interface SessionCanvasProps {
  graph: ExecutionGraph;
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** The box happening right now: it glows, its connector flows, and the view follows it until moved. */
  liveId?: string | null;
  className?: string;
}

export function SessionCanvas({ graph, selectedId, onSelect, liveId = null, className }: SessionCanvasProps) {
  const layout = useMemo(() => layoutSession(graph), [graph]);
  const nodes = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph.nodes]);
  const agentName = useCallback((id: string) => graph.agents[id]?.name ?? id.replace(/^helper:/, ''), [graph.agents]);
  const containerRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const [legendOpen, setLegendOpen] = useState(false);
  const interacted = useRef(false);
  const drag = useRef<{ pointer: number; startX: number; startY: number; x: number; y: number } | null>(null);
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const size = () => ({ w: containerRef.current?.clientWidth ?? 0, h: containerRef.current?.clientHeight ?? 0 });
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const liveRef = useRef(liveId);
  liveRef.current = liveId;

  const centreOn = useCallback((box: Box, k: number) => {
    const { w, h } = size();
    setView({ k, x: w / 2 - (box.x + box.w / 2) * k, y: h / 2 - (box.y + box.h / 2) * k });
  }, []);

  const autoView = useCallback(() => {
    const { w, h } = size();
    const current = layoutRef.current;
    const fitted = fitView(current, w, h);
    const live = liveRef.current ? current.byNode.get(liveRef.current) : undefined;
    const fits = current.width * fitted.k <= w + 0.5 && current.height * fitted.k <= h + 0.5;
    if (!live || fits) setView(fitted);
    else centreOn(live, Math.max(fitted.k, FOLLOW_ZOOM));
  }, [centreOn]);

  useEffect(() => {
    interacted.current = false;
  }, [graph.root_run_id]);
  useEffect(() => {
    if (!interacted.current) autoView();
  }, [autoView, layout.width, layout.height, liveId]);
  useEffect(() => {
    const element = containerRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!interacted.current) autoView();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [autoView]);

  const zoomAt = useCallback((factor: number, px?: number, py?: number) => {
    interacted.current = true;
    setView((current) => {
      const k = clamp(current.k * factor, MIN_ZOOM, MAX_ZOOM);
      const { w, h } = size();
      const cx_ = px ?? w / 2;
      const cy_ = py ?? h / 2;
      return { k, x: cx_ - ((cx_ - current.x) * k) / current.k, y: cy_ - ((cy_ - current.y) * k) / current.k };
    });
  }, []);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      if ((event.target as Element).closest('[data-overlay]')) return;
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      zoomAt(Math.exp(-event.deltaY * 0.0015), event.clientX - rect.left, event.clientY - rect.top);
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [zoomAt]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    const target = event.target as Element;
    if (event.button !== 0 || target.closest('[data-card]') || target.closest('[data-overlay]')) return;
    drag.current = { pointer: event.pointerId, startX: event.clientX, startY: event.clientY, x: view.x, y: view.y };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.pointer !== event.pointerId) return;
    interacted.current = true;
    setView((current) => ({ ...current, x: d.x + event.clientX - d.startX, y: d.y + event.clientY - d.startY }));
  };
  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointer === event.pointerId) {
      drag.current = null;
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === '+' || event.key === '=') zoomAt(1.2);
    else if (event.key === '-' || event.key === '_') zoomAt(1 / 1.2);
    else if (event.key === '0') {
      interacted.current = false;
      autoView();
    } else return;
    event.preventDefault();
  };
  const followLive = () => {
    const live = liveId ? layout.byNode.get(liveId) : undefined;
    interacted.current = false;
    if (live) centreOn(live, Math.max(view.k, FOLLOW_ZOOM));
    else autoView();
  };

  const stats = useMemo(() => sessionStats(graph, layout), [graph, layout]);
  /** A card that gets the focus (Tab, or back from its details) is brought into view by moving the map. */
  const showCard = (box: Box) => {
    const { w, h } = size();
    const left = view.x + box.x * view.k;
    const top = view.y + box.y * view.k;
    if (left >= 0 && top >= 0 && left + box.w * view.k <= w && top + box.h * view.k <= h) return;
    interacted.current = true;
    centreOn(box, view.k);
  };

  return (
    <div
      ref={containerRef}
      role="region"
      aria-label="Detailed map"
      tabIndex={0}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onScroll={(event) => {
        // The map moves by its own transform: undo any scroll the browser makes to show a focused card.
        event.currentTarget.scrollLeft = 0;
        event.currentTarget.scrollTop = 0;
      }}
      className={cx(
        'relative h-full w-full cursor-grab touch-none select-none overflow-hidden rounded-xl border border-zinc-200 active:cursor-grabbing focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500 dark:border-zinc-800',
        'bg-[radial-gradient(circle_at_1px_1px,theme(colors.zinc.300)_1px,transparent_0)] bg-zinc-50 dark:bg-[radial-gradient(circle_at_1px_1px,theme(colors.zinc.800)_1px,transparent_0)] dark:bg-zinc-950',
        className,
      )}
      style={{ backgroundSize: `${22 * view.k}px ${22 * view.k}px`, backgroundPosition: `${view.x}px ${view.y}px` }}
    >
      <p className="sr-only">
        {`${stats.requests} request${stats.requests === 1 ? '' : 's'} and ${stats.actions} action${stats.actions === 1 ? '' : 's'}. `}
        Drag to move the map; scroll, the zoom buttons or the plus and minus keys to zoom; 0 shows the whole map, or the live work when the map is too large. Tab moves between cards, Enter or
        Space opens the details, Escape closes them.
      </p>
      <div
        role="group"
        aria-label={`Detailed map of “${graph.title}”`}
        className="absolute left-0 top-0 origin-top-left"
        style={{ width: layout.width, height: layout.height, transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}
      >
        <svg width={layout.width} height={layout.height} className="absolute inset-0 overflow-visible" aria-hidden>
          <defs>
            {(['idle', 'active', 'failed', 'result'] as const).map((tone) => (
              <marker key={tone} id={`${uid}-${tone}`} viewBox="0 0 10 10" refX="7" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
                <path
                  d="M1 1 L9 5 L1 9 z"
                  className={cx(
                    tone === 'idle' && 'fill-zinc-300 dark:fill-zinc-600',
                    tone === 'active' && 'fill-blue-500',
                    tone === 'failed' && 'fill-red-400',
                    tone === 'result' && 'fill-emerald-400',
                  )}
                />
              </marker>
            ))}
          </defs>
          {layout.links.map((link) => {
            const tone = link.active ? 'active' : link.failed ? 'failed' : link.kind === 'result' ? 'result' : 'idle';
            return (
              <path
                key={link.id}
                d={link.d}
                data-link={link.kind}
                data-active={link.active ? 'true' : 'false'}
                fill="none"
                strokeLinecap="round"
                strokeWidth={link.kind === 'spine' || link.kind === 'result' ? 2.5 : 2}
                strokeDasharray={link.kind === 'answer' ? '3 5' : undefined}
                markerEnd={link.kind === 'answer' ? undefined : `url(#${uid}-${tone})`}
                className={cx(
                  link.active && 'edge-active stroke-blue-500',
                  !link.active && link.failed && 'stroke-red-300 dark:stroke-red-500/60',
                  !link.active && !link.failed && link.kind === 'result' && 'stroke-emerald-300 dark:stroke-emerald-500/60',
                  !link.active && !link.failed && link.kind !== 'result' && 'stroke-zinc-300 dark:stroke-zinc-700',
                )}
              />
            );
          })}
        </svg>
        {layout.boxes.map((box) => {
          const node = nodes.get(box.nodeId);
          if (!node) return null;
          return (
            <MapCard
              key={box.id}
              box={box}
              node={node}
              graph={graph}
              layout={layout}
              agentName={agentName}
              selected={selectedId === box.nodeId && box.role !== 'answer'}
              live={liveId === box.nodeId && box.role !== 'answer'}
              onSelect={onSelect}
              onFocusCard={showCard}
              stats={stats}
            />
          );
        })}
      </div>

      <div data-overlay className="absolute right-3 top-3 flex items-center gap-0.5 rounded-lg border border-zinc-200 bg-white/90 p-1 shadow-sm backdrop-blur dark:border-zinc-700 dark:bg-zinc-900/90">
        <ToolButton label="Zoom out" onClick={() => zoomAt(1 / 1.2)}>
          <Minus className="h-4 w-4" />
        </ToolButton>
        <span className="w-11 text-center text-xs tabular-nums text-zinc-600 dark:text-zinc-300">{Math.round(view.k * 100)}%</span>
        <ToolButton label="Zoom in" onClick={() => zoomAt(1.2)}>
          <Plus className="h-4 w-4" />
        </ToolButton>
        <ToolButton
          label="Fit the whole map"
          onClick={() => {
            interacted.current = true;
            const { w, h } = size();
            setView(fitView(layout, w, h));
          }}
        >
          <Maximize2 className="h-4 w-4" />
        </ToolButton>
        {liveId && (
          <ToolButton label="Follow the live work" onClick={followLive}>
            <Crosshair className="h-4 w-4 text-blue-600 dark:text-blue-400" />
          </ToolButton>
        )}
        <ToolButton label={legendOpen ? 'Hide the legend' : 'Show the legend'} onClick={() => setLegendOpen((open) => !open)} pressed={legendOpen}>
          <Info className="h-4 w-4" />
        </ToolButton>
      </div>

      {legendOpen && <SessionLegend />}
      <MiniMap layout={layout} view={view} size={size} liveId={liveId} onMove={(v) => { interacted.current = true; setView(v); }} />
    </div>
  );
}

function ToolButton({ label, onClick, children, pressed }: { label: string; onClick: () => void; children: ReactNode; pressed?: boolean }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      onClick={onClick}
      className={cx(
        'inline-flex h-7 w-7 items-center justify-center rounded-md text-zinc-600 hover:bg-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500 dark:text-zinc-300 dark:hover:bg-zinc-800',
        pressed && 'bg-zinc-100 dark:bg-zinc-800',
      )}
    >
      {children}
    </button>
  );
}

// ------------------------------------------------------------------ cards

interface Stats {
  requests: number;
  actions: number;
  helpers: number;
  failed: number;
  files: number;
  tokens: number;
}

function sessionStats(graph: ExecutionGraph, layout: SessionLayout): Stats {
  const tasks = graph.nodes.filter((n): n is SessionNode => n.kind === 'task');
  const requests = layout.requests;
  const files = new Set(requests.flatMap((r) => r.files_changed ?? []));
  return {
    requests: requests.length,
    actions: requests.reduce((sum, r) => sum + (r.usage?.tool_calls ?? 0), 0),
    helpers: tasks.filter((n) => n.agent_id.startsWith('helper:')).length,
    failed: tasks.filter((n) => n.parent_id !== layout.requests[0]?.parent_id && n.status === 'failed').length,
    files: files.size,
    tokens: requests.reduce((sum, r) => sum + (r.usage?.input_tokens ?? 0) + (r.usage?.output_tokens ?? 0), 0),
  };
}

interface MapCardProps {
  box: Box;
  node: GraphNode;
  graph: ExecutionGraph;
  layout: SessionLayout;
  agentName: (id: string) => string;
  selected: boolean;
  live: boolean;
  onSelect: (id: string) => void;
  onFocusCard: (box: Box) => void;
  stats: Stats;
}

function MapCard({ box, node, graph, layout, agentName, selected, live, onSelect, onFocusCard, stats }: MapCardProps) {
  const status = nodeStatus(node);
  // The request's own number (the same in Steps and in its details), else its place on the map.
  // 0: a request whose start is not read (a long session read from its middle).
  const earlier = node.kind === 'task' && node.task_id === 't0';
  const index = box.role !== 'request' || earlier ? 0 : ((node.kind === 'task' ? requestNumber(node) : null) ?? layout.requests.findIndex((r) => r.id === node.id) + 1);
  const label = cardLabel(box, node, index, status.label, agentName, graph.title);
  return (
    <div
      role="button"
      tabIndex={0}
      data-card
      data-node-id={box.role === 'answer' ? undefined : box.nodeId}
      onFocus={() => onFocusCard(box)}
      data-role={box.role}
      data-status={node.status}
      data-live={live ? 'true' : undefined}
      aria-label={label}
      aria-pressed={selected}
      onClick={() => onSelect(box.nodeId)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect(box.nodeId);
        }
      }}
      className={cx(
        'absolute cursor-pointer outline-none transition-shadow focus-visible:ring-2 focus-visible:ring-accent-500',
        selected && 'ring-2 ring-accent-500 ring-offset-2 ring-offset-zinc-50 dark:ring-offset-zinc-950',
      )}
      style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
    >
      {live && <span aria-hidden className="node-live pointer-events-none absolute -inset-1.5 rounded-2xl bg-blue-400/30 blur-md dark:bg-blue-500/30" />}
      {box.role === 'session' && <SessionCard node={node as RootGraphNode} graph={graph} stats={stats} />}
      {box.role === 'request' && <RequestCard node={node as SessionNode} index={index} live={live} />}
      {box.role === 'action' && <ActionCard node={node as SessionNode} live={live} agentName={agentName} />}
      {box.role === 'answer' && <AnswerCard node={node as SessionNode} agent={agentName('coding-agent')} />}
      {box.role === 'result' && node.kind === 'result' && <ResultCard text={node.output_preview} pending={node.status !== 'completed'} />}
    </div>
  );
}

function cardLabel(box: Box, node: GraphNode, index: number, status: string, agentName: (id: string) => string, title: string): string {
  if (box.role === 'session') return `Session: ${title}. ${agentName('coding-agent')}. Status: ${status}`;
  if (box.role === 'result') return `Latest answer. Status: ${status}`;
  if (node.kind !== 'task') return status;
  if (box.role === 'request') return `${index ? `Request ${index}` : 'Earlier request'}: ${node.title}. Status: ${status}`;
  if (box.role === 'answer') return `Answer to request: ${node.title}`;
  if (node.agent_id.startsWith('helper:')) return `Helper (${node.agent_id.slice(7)}): ${node.title}. Status: ${status}`;
  return `Action: ${node.title}. Status: ${status}`;
}

const STATUS_PILL: Record<string, string> = {
  running: 'bg-blue-50 text-blue-700 ring-blue-200 dark:bg-blue-500/15 dark:text-blue-300 dark:ring-blue-500/30',
  completed: 'bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-500/30',
  failed: 'bg-red-50 text-red-700 ring-red-200 dark:bg-red-500/15 dark:text-red-300 dark:ring-red-500/30',
  cancelled: 'bg-zinc-100 text-zinc-600 ring-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:ring-zinc-700',
  pending: 'bg-zinc-100 text-zinc-600 ring-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:ring-zinc-700',
};

function StatusPill({ status }: { status: string }) {
  const text = status === 'running' ? 'Working' : status === 'completed' ? 'Done' : status === 'failed' ? 'Failed' : status === 'cancelled' ? 'Stopped' : 'Waiting';
  return (
    <span className={cx('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset', STATUS_PILL[status] ?? STATUS_PILL.pending)}>
      {status === 'running' && <Loader2 className="h-3 w-3 animate-spin" aria-hidden />}
      {text}
    </span>
  );
}

function StatusMark({ status }: { status: string }) {
  if (status === 'running') return <Loader2 className="h-4 w-4 animate-spin text-blue-600 dark:text-blue-400" aria-label="Working" />;
  if (status === 'failed') return <X className="h-4 w-4 text-red-600 dark:text-red-400" aria-label="Failed" />;
  if (status === 'cancelled') return <Ban className="h-4 w-4 text-zinc-400" aria-label="Stopped" />;
  return <Check className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-label="Done" />;
}

/** A thin bar of the kinds of work a request did, in proportion. */
export function WorkMix({ counts, className }: { counts: Partial<Record<string, number>>; className?: string }) {
  const entries = KIND_ORDER.map((kind) => [kind, counts[kind] ?? 0] as const).filter(([, n]) => n > 0);
  const total = entries.reduce((sum, [, n]) => sum + n, 0);
  if (!total) return null;
  return (
    <div className={cx('flex h-1.5 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800', className)} title={entries.map(([k, n]) => `${KINDS[k].label}: ${n}`).join(' · ')}>
      {entries.map(([kind, n]) => (
        <span key={kind} data-kind={kind} className={cx('h-full', KINDS[kind].bar)} style={{ width: `${(n / total) * 100}%` }} />
      ))}
    </div>
  );
}

function countsOf(node: SessionNode): Record<string, number> {
  if (node.categories) return node.categories;
  const counts: Record<string, number> = {};
  for (const [tool, n] of Object.entries(node.tools_used ?? {})) {
    const kind = tool.startsWith('mcp__') ? 'tool' : TOOL_KIND[tool] ?? 'other';
    counts[kind] = (counts[kind] ?? 0) + n;
  }
  return counts;
}

function Fact({ value, label }: { value: string; label: string }) {
  return (
    <div className="min-w-0">
      <p className="truncate text-sm font-semibold tabular-nums text-zinc-900 dark:text-zinc-100">{value}</p>
      <p className="truncate text-[11px] text-zinc-500 dark:text-zinc-400">{label}</p>
    </div>
  );
}

function SessionCard({ node, graph, stats }: { node: RootGraphNode; graph: ExecutionGraph; stats: Stats }) {
  return (
    <div className="flex h-full flex-col gap-3 rounded-2xl border border-zinc-200 bg-gradient-to-br from-white to-accent-50/60 p-4 shadow-sm dark:border-zinc-700 dark:from-zinc-900 dark:to-accent-950/40">
      <div className="flex items-center gap-2">
        <AgentChip name={node.label} size="md" />
        <span className="ml-auto">
          <StatusPill status={node.status === 'running' ? 'running' : 'completed'} />
        </span>
      </div>
      <p className="line-clamp-2 text-sm font-medium leading-snug text-zinc-800 dark:text-zinc-200">{graph.title}</p>
      <div className="grid grid-cols-3 gap-x-3 gap-y-2.5 border-t border-zinc-200/70 pt-3 dark:border-zinc-700/70">
        <Fact value={String(stats.requests)} label={stats.requests === 1 ? 'request' : 'requests'} />
        <Fact value={String(stats.actions)} label={stats.actions === 1 ? 'action' : 'actions'} />
        <Fact value={String(stats.helpers)} label={stats.helpers === 1 ? 'helper' : 'helpers'} />
        <Fact value={String(stats.files)} label={stats.files === 1 ? 'file changed' : 'files changed'} />
        <Fact value={formatDuration(node.usage?.duration_s)} label="time" />
        <Fact value={formatTokens(stats.tokens)} label="new tokens" />
      </div>
      {stats.failed > 0 && <p className="text-[11px] font-medium text-red-600 dark:text-red-400">{stats.failed} action{stats.failed === 1 ? '' : 's'} failed along the way</p>}
    </div>
  );
}

function RequestCard({ node, index, live }: { node: SessionNode; index: number; live: boolean }) {
  const counts = countsOf(node);
  const files = node.files_changed?.length ?? 0;
  const tokens = (node.usage?.input_tokens ?? 0) + (node.usage?.output_tokens ?? 0);
  return (
    <div
      className={cx(
        'flex h-full flex-col gap-2 rounded-2xl border bg-white p-3.5 shadow-sm transition-colors dark:bg-zinc-900',
        live || node.status === 'running' ? 'border-blue-300 dark:border-blue-500/50' : 'border-zinc-200 hover:border-zinc-300 dark:border-zinc-700 dark:hover:border-zinc-600',
      )}
    >
      <div className="flex items-center gap-2">
        <span className="inline-flex h-6 min-w-6 items-center justify-center rounded-full bg-accent-600 px-1.5 text-[11px] font-semibold text-white">{index || '…'}</span>
        <StatusPill status={node.status} />
        <span className="ml-auto truncate text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
          {formatTime(node.started_at)}
          {node.usage?.duration_s ? ` · ${formatDuration(node.usage.duration_s)}` : ''}
        </span>
      </div>
      <p className="line-clamp-3 text-[13px] font-medium leading-snug text-zinc-900 dark:text-zinc-100">{node.input_summary || node.title}</p>
      <div className="mt-auto space-y-2">
        <WorkMix counts={counts} />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-500 dark:text-zinc-400">
          <span className="tabular-nums">
            <strong className="font-semibold text-zinc-700 dark:text-zinc-200">{node.usage?.tool_calls ?? 0}</strong> actions
          </span>
          {files > 0 && (
            <span className="tabular-nums">
              <strong className="font-semibold text-amber-700 dark:text-amber-300">{files}</strong> {files === 1 ? 'file' : 'files'} changed
            </span>
          )}
          {tokens > 0 && <span className="tabular-nums">{formatTokens(tokens)} tokens</span>}
          {node.error && <span className="font-medium text-red-600 dark:text-red-400">{node.error.replace(' along the way', '')}</span>}
        </div>
      </div>
    </div>
  );
}

function ActionCard({ node, live, agentName }: { node: SessionNode; live: boolean; agentName: (id: string) => string }) {
  const earlier = /^\d+ earlier actions$/.test(node.title);
  if (earlier) {
    return (
      <div className="flex h-full flex-col justify-center gap-1.5 rounded-xl border border-dashed border-zinc-300 bg-white/70 px-3 text-xs text-zinc-500 dark:border-zinc-700 dark:bg-zinc-900/60 dark:text-zinc-400">
        <span className="font-medium text-zinc-700 dark:text-zinc-300">{node.title}</span>
        <WorkMix counts={countsOf(node)} />
      </div>
    );
  }
  const kind = actionKind(node);
  const style = KINDS[kind];
  const Icon = style.icon;
  const { main, sub, mono } = actionLines(node, kind, agentName);
  const failed = node.status === 'failed';
  const running = node.status === 'running';
  return (
    <div
      data-kind={kind}
      className={cx(
        'flex h-full items-center gap-2.5 overflow-hidden rounded-xl border bg-white pl-0 pr-3 shadow-sm dark:bg-zinc-900',
        failed && 'border-red-300 bg-red-50/70 dark:border-red-500/50 dark:bg-red-950/30',
        running && 'border-blue-400 dark:border-blue-500/60',
        live && 'shadow-blue-200 dark:shadow-blue-900',
        !failed && !running && 'border-zinc-200 hover:border-zinc-300 dark:border-zinc-700 dark:hover:border-zinc-600',
      )}
    >
      <span aria-hidden className={cx('h-full w-1 shrink-0', style.bar)} />
      <span aria-hidden className={cx('inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg', style.tile)}>
        <Icon className="h-4 w-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className={cx('truncate text-[13px] font-medium text-zinc-900 dark:text-zinc-100', mono && 'font-mono text-[12px]')} title={node.title}>
          {main}
        </p>
        <p className="truncate text-[11px] text-zinc-500 dark:text-zinc-400">{sub}</p>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-0.5">
        <StatusMark status={node.status} />
        {node.usage?.duration_s ? <span className="text-[10px] tabular-nums text-zinc-400">{formatDuration(node.usage.duration_s)}</span> : null}
      </div>
    </div>
  );
}

function AnswerCard({ node, agent }: { node: SessionNode; agent: string }) {
  return (
    <div className="flex h-full flex-col gap-1.5 rounded-2xl rounded-tl-md border border-emerald-200 bg-emerald-50/70 p-3 shadow-sm dark:border-emerald-500/30 dark:bg-emerald-950/30">
      <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-emerald-700 dark:text-emerald-300">
        <MessageSquareText className="h-3.5 w-3.5" aria-hidden />
        {agent}’s answer
      </p>
      <p className="line-clamp-4 text-[12.5px] leading-snug text-zinc-700 dark:text-zinc-300">{plainPreview(node.output_preview)}</p>
    </div>
  );
}

function ResultCard({ text, pending }: { text: string | null; pending: boolean }) {
  return (
    <div
      className={cx(
        'flex h-full flex-col gap-2 rounded-2xl border-2 p-4 shadow-sm',
        pending
          ? 'border-dashed border-zinc-300 bg-white/80 dark:border-zinc-700 dark:bg-zinc-900/70'
          : 'border-emerald-300 bg-gradient-to-br from-emerald-50 to-white dark:border-emerald-500/40 dark:from-emerald-950/50 dark:to-zinc-900',
      )}
    >
      <p className="flex items-center gap-2 text-sm font-semibold text-zinc-900 dark:text-zinc-100">
        <span className={cx('inline-flex h-7 w-7 items-center justify-center rounded-full', pending ? 'bg-zinc-100 text-zinc-500 dark:bg-zinc-800' : 'bg-emerald-500 text-white')}>
          <Flag className="h-3.5 w-3.5" aria-hidden />
        </span>
        Latest answer
        <span className="ml-auto">
          <StatusPill status={pending ? 'pending' : 'completed'} />
        </span>
      </p>
      <p className="line-clamp-5 text-[12.5px] leading-snug text-zinc-700 dark:text-zinc-300">
        {pending ? 'The session is still working on its last request.' : plainPreview(text) || 'No answer yet.'}
      </p>
    </div>
  );
}

// ------------------------------------------------------------------ legend and mini-map

export function SessionLegend() {
  return (
    <div data-overlay className="absolute bottom-3 left-3 w-64 rounded-xl border border-zinc-200 bg-white/95 p-3 text-xs shadow-lg backdrop-blur dark:border-zinc-700 dark:bg-zinc-900/95">
      <p className="mb-2 font-semibold text-zinc-900 dark:text-zinc-100">Kinds of work</p>
      <ul className="grid grid-cols-2 gap-x-3 gap-y-1.5" aria-label="Kinds of work">
        {KIND_ORDER.map((kind) => {
          const Icon = KINDS[kind].icon;
          return (
            <li key={kind} className="flex items-center gap-1.5 text-zinc-700 dark:text-zinc-300">
              <span className={cx('inline-flex h-5 w-5 items-center justify-center rounded-md', KINDS[kind].tile)}>
                <Icon className="h-3 w-3" aria-hidden />
              </span>
              {KINDS[kind].label}
            </li>
          );
        })}
      </ul>
      <p className="mb-1.5 mt-3 font-semibold text-zinc-900 dark:text-zinc-100">Status</p>
      <ul className="space-y-1 text-zinc-700 dark:text-zinc-300" aria-label="Status">
        <li className="flex items-center gap-1.5"><Loader2 className="h-3.5 w-3.5 text-blue-600" aria-hidden />Working now (it glows, its connector flows)</li>
        <li className="flex items-center gap-1.5"><Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden />Done</li>
        <li className="flex items-center gap-1.5"><X className="h-3.5 w-3.5 text-red-600" aria-hidden />Failed</li>
        <li className="flex items-center gap-1.5"><Ban className="h-3.5 w-3.5 text-zinc-400" aria-hidden />Stopped before its end</li>
      </ul>
    </div>
  );
}

const MINI_W = 200;

function MiniMap({
  layout,
  view,
  size,
  liveId,
  onMove,
}: {
  layout: SessionLayout;
  view: View;
  size: () => { w: number; h: number };
  liveId: string | null;
  onMove: (view: View) => void;
}) {
  const scale = MINI_W / layout.width;
  const height = Math.min(140, Math.max(48, layout.height * scale));
  const s = Math.min(scale, height / layout.height);
  const { w, h } = size();
  if (!w || (layout.width * view.k <= w && layout.height * view.k <= h)) return null; // everything is in sight
  const frame = { x: -view.x / view.k, y: -view.y / view.k, w: w / view.k, h: h / view.k };
  const jump = (event: PointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const wx = (event.clientX - rect.left) / s;
    const wy = (event.clientY - rect.top) / s;
    onMove({ k: view.k, x: w / 2 - wx * view.k, y: h / 2 - wy * view.k });
  };
  return (
    <div data-overlay className="absolute bottom-3 right-3 rounded-lg border border-zinc-200 bg-white/90 p-1.5 shadow-sm backdrop-blur dark:border-zinc-700 dark:bg-zinc-900/90">
      <svg
        width={layout.width * s}
        height={layout.height * s}
        role="img"
        aria-label="Mini-map: click to move there"
        className="cursor-pointer"
        onPointerDown={(event) => {
          event.stopPropagation();
          jump(event);
        }}
      >
        {layout.boxes.map((box) => (
          <rect
            key={box.id}
            x={box.x * s}
            y={box.y * s}
            width={Math.max(1, box.w * s)}
            height={Math.max(1, box.h * s)}
            rx={1.5}
            className={cx(
              box.nodeId === liveId && box.role !== 'answer' ? 'fill-blue-500' : box.role === 'request' ? 'fill-accent-300 dark:fill-accent-700' : box.role === 'answer' || box.role === 'result' ? 'fill-emerald-300 dark:fill-emerald-700' : 'fill-zinc-300 dark:fill-zinc-600',
            )}
          />
        ))}
        <rect x={frame.x * s} y={frame.y * s} width={frame.w * s} height={frame.h * s} rx={2} className="fill-accent-500/10 stroke-accent-500" strokeWidth={1.25} />
      </svg>
    </div>
  );
}
