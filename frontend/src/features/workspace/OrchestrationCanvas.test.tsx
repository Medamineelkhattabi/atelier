import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { workspaceGraph } from '../../test/graphFixtures';
import { renderWithProviders } from '../../test/utils';
import { sessionGraph } from '../claude/testFixtures';
import { layoutGraph } from './graphLayout';
import { OrchestrationCanvas } from './OrchestrationCanvas';

function renderCanvas(onSelect = vi.fn(), selectedId: string | null = null) {
  const graph = workspaceGraph();
  const view = renderWithProviders(<OrchestrationCanvas graph={graph} selectedId={selectedId} onSelect={onSelect} />);
  return { ...view, graph, onSelect };
}

describe('OrchestrationCanvas', () => {
  it('renders one focusable box per graph node, described in plain words', () => {
    const { container } = renderCanvas();
    const nodes = container.querySelectorAll('[data-node-id]');
    expect(nodes).toHaveLength(9);
    for (const node of nodes) expect(node).toHaveAttribute('tabindex', '0');

    expect(screen.getByRole('button', { name: /^Your request: Add input validation.*Given to Orchestrator.*Status: Working/ })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Step: / })).toHaveLength(6);
    expect(
      screen.getByRole('button', { name: 'Step: Review the security impact. Team member: Security reviewer. Status: Needs your approval. Tried 2 times. Waiting for your approval' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Approval: Run a command\. Status: Waiting for you/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Final result. Status: Not ready yet' })).toBeInTheDocument();
    // Node visuals: agent initials and status chip text.
    const security = container.querySelector('[data-node-id="t-c"]') as HTMLElement;
    expect(within(security).getByText('SR')).toBeInTheDocument();
    expect(within(security).getByText('Needs your approval')).toBeInTheDocument();
    expect(security).toHaveAttribute('data-status', 'waiting_approval');
  });

  it('draws every edge with its kind and animates only the edges the API marks active', () => {
    const { container, graph } = renderCanvas();
    const paths = [...container.querySelectorAll('path[data-edge-id]')];
    expect(paths).toHaveLength(graph.edges.length);
    const active = paths.filter((p) => p.getAttribute('data-active') === 'true');
    expect(active.map((p) => p.getAttribute('data-edge-id')).sort()).toEqual(['e2', 'e3', 'e4', 'e8', 'e9']);
    for (const path of paths) {
      const animated = path.getAttribute('class')?.split(' ').includes('edge-active') ?? false;
      expect(animated).toBe(path.getAttribute('data-active') === 'true');
    }
    // Kinds keep their own style: hand-offs are dashed, with their summary as label.
    expect(container.querySelector('path[data-edge-id="e10"]')).toHaveAttribute('data-kind', 'consolidates');
    expect(container.querySelector('path[data-edge-id="e4"]')).toHaveAttribute('stroke-dasharray', '6 4');
    expect(screen.getByText('Codebase map')).toBeInTheDocument();
    // The planner's line to a task that also waits for prerequisites is faint, not removed.
    expect(container.querySelector('path[data-edge-id="e11"]')).toHaveAttribute('data-faint', 'true');
    expect(container.querySelector('path[data-edge-id="e1"]')).not.toHaveAttribute('data-faint');
  });

  it('cuts a long hand-off summary to the space between the boxes, with the whole of it on hover', () => {
    const graph = workspaceGraph();
    const summary = 'Three entry points found, all in the signup controller';
    graph.edges = graph.edges.map((edge) => (edge.id === 'e4' ? { ...edge, label: summary } : edge));
    const { container } = renderWithProviders(<OrchestrationCanvas graph={graph} selectedId={null} onSelect={vi.fn()} />);
    const label = [...container.querySelectorAll('text')].find((t) => t.querySelector('title')?.textContent === summary)!;
    expect(label).toBeDefined();
    const shown = label.textContent!.replace(summary, '');
    expect(shown).toBe('Three entry…');
    const edge = layoutGraph(graph).edges.find((e) => e.id === 'e4')!;
    expect(shown.length * 5.5).toBeLessThanOrEqual(edge.labelRoom);
  });

  it('shows an interrupted task\'s result as interrupted (it can be continued), not as a failure', () => {
    const graph = workspaceGraph();
    graph.nodes = graph.nodes.map((node) => (node.kind === 'result' ? ({ ...node, status: 'interrupted' } as unknown as typeof node) : node));
    const { container } = renderWithProviders(<OrchestrationCanvas graph={graph} selectedId={null} onSelect={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Final result. Status: Interrupted' })).toBeInTheDocument();
    const result = container.querySelector('[data-node-id="result"]') as HTMLElement;
    expect(within(result).getByText('Interrupted')).toBeInTheDocument();
    expect(within(result).queryByText(/Couldn't finish|Failed/)).not.toBeInTheDocument();
  });

  it('groups a nested plan in a labelled sub-lane', () => {
    const { container } = renderCanvas();
    const lane = container.querySelector('[data-lane-id]') as HTMLElement;
    expect(lane).not.toBeNull();
    expect(within(lane).getByText('Split by Software engineer · 2 steps')).toBeInTheDocument();
  });

  it('opens the inspector from the keyboard (Enter, Space) and the mouse', async () => {
    const { onSelect } = renderCanvas();
    const user = userEvent.setup();
    const node = screen.getByRole('button', { name: /^Step: Map the signup code/ });
    node.focus();
    expect(node).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onSelect).toHaveBeenLastCalledWith('t-a');
    fireEvent.keyDown(screen.getByRole('button', { name: /^Final result/ }), { key: ' ' });
    expect(onSelect).toHaveBeenLastCalledWith('result');
    await user.click(screen.getByRole('button', { name: /^Approval: / }));
    expect(onSelect).toHaveBeenLastCalledWith('ap-1');
  });

  it('marks the selected node and offers zoom, fit and a legend', async () => {
    renderCanvas(vi.fn(), 't-b');
    expect(screen.getByRole('button', { name: /^Step: Write the tests/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /^Step: Map the signup code/ })).toHaveAttribute('aria-pressed', 'false');
    const user = userEvent.setup();
    expect(screen.getByLabelText('Zoom 100 percent')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(screen.getByLabelText('Zoom 120 percent')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Zoom out' }));
    expect(screen.getByLabelText('Zoom 100 percent')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show legend' }));
    const legend = screen.getByRole('note', { name: 'Legend' });
    expect(within(legend).getByText('Hand-off')).toBeInTheDocument();
    expect(within(legend).getByText(/work in progress right now/)).toBeInTheDocument();
    expect(within(legend).getByText('Needs your approval')).toBeInTheDocument();
  });
});

describe('OrchestrationCanvas: a coding agent session (read-only)', () => {
  afterEach(() => vi.restoreAllMocks());
  const LIVE = 'task:s1:t2:a3';

  function renderSession(liveId: string | null = LIVE) {
    const graph = sessionGraph();
    const view = renderWithProviders(<OrchestrationCanvas graph={graph} selectedId={null} onSelect={vi.fn()} source="session" liveId={liveId} />);
    return { ...view, graph };
  }

  it('names each box for what it is: the session, its requests, actions, helper and latest answer', () => {
    const { container } = renderSession();
    expect(screen.getByRole('button', { name: 'Session: Fix the login bug. Nova. Status: Working' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request 1: Find why the login fails. Status: Done' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Helper (Explore): Find the login tests. Status: Done' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Action: Edit app/login.py. Status: Done' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Latest answer. Status: Not ready yet' })).toBeInTheDocument();
    // On the boxes: "Request 2" heads the request, "SESSION" the root, "Latest answer" the result.
    expect(within(container.querySelector('[data-node-id="task:s1:t2"]') as HTMLElement).getByText('Request 2')).toBeInTheDocument();
    expect(within(container.querySelector('[data-node-id="run:s1"]') as HTMLElement).getByText('SESSION')).toBeInTheDocument();
    expect(within(container.querySelector('[data-node-id="result:s1"]') as HTMLElement).getByText('Latest answer')).toBeInTheDocument();
    // Bands: the helpers of request 1, the actions of request 2.
    expect([...container.querySelectorAll('[data-lane-id]')].map((lane) => lane.textContent)).toEqual(['1 helper', '3 actions']);
  });

  it('counts the actions summed up in a first "N earlier actions" box', () => {
    const graph = sessionGraph();
    const first = graph.nodes.find((n) => n.id === 'task:s1:t2:a1');
    if (first?.kind === 'task') first.depends_on = ['task:s1:t2:a0'];
    const earlier = { ...(first as Extract<typeof first, { kind: 'task' }>), id: 'task:s1:t2:a0', title: '12 earlier actions', depends_on: [] };
    graph.nodes.push(earlier);
    const { container } = renderWithProviders(<OrchestrationCanvas graph={graph} selectedId={null} onSelect={vi.fn()} source="session" />);
    expect(container.querySelectorAll('[data-lane-id]')[1]).toHaveTextContent('15 actions');
  });

  it('shows the live action pulsing, running boxes with a spinner, and animates only the active connections', () => {
    const { container, graph } = renderSession();
    const live = container.querySelector(`[data-node-id="${LIVE}"]`)!;
    expect(live).toHaveAttribute('data-live', 'true');
    expect(live.querySelector('.node-live')).not.toBeNull();
    expect(container.querySelectorAll('[data-live]')).toHaveLength(1);
    const spinning = [...container.querySelectorAll('[data-spinner]')].map((el) => el.closest('[data-node-id]')!.getAttribute('data-node-id'));
    expect(spinning.sort()).toEqual(['run:s1', 'task:s1:t2', LIVE].sort());
    const animated = [...container.querySelectorAll('path[data-edge-id]')].filter((p) => p.getAttribute('class')?.split(' ').includes('edge-active'));
    expect(animated.map((p) => p.getAttribute('data-edge-id')).sort()).toEqual(graph.edges.filter((e) => e.active).map((e) => e.id).sort());
  });

  it('explains its own connections in the legend (no hand-offs or approvals)', async () => {
    renderSession();
    await userEvent.click(screen.getByRole('button', { name: 'Show legend' }));
    const legend = screen.getByRole('note', { name: 'Legend' });
    expect(within(legend).getByText('Starts')).toBeInTheDocument();
    expect(within(legend).getByText('Comes after')).toBeInTheDocument();
    expect(within(legend).queryByText('Hand-off')).not.toBeInTheDocument();
    expect(within(legend).queryByText(/Diamond/)).not.toBeInTheDocument();
  });

  it('keeps the live box in view when the map does not fit, until the owner moves the map', async () => {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(200);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(150);
    const graph = sessionGraph();
    const layout = layoutGraph(graph, { subLanes: 'stacked' });
    const centredOn = (id: string, k: number) => {
      const n = layout.byId.get(id)!;
      const r = (v: number) => Math.round(v * 10) / 10;
      return `translate(${r(100 - (n.x + n.width / 2) * k)} ${r(75 - (n.y + n.height / 2) * k)}) scale(${k})`;
    };
    const transform = (c: HTMLElement) => c.querySelector('svg > g')!.getAttribute('transform');
    const view = renderWithProviders(<OrchestrationCanvas graph={graph} selectedId={null} onSelect={vi.fn()} source="session" liveId={LIVE} />);
    expect(transform(view.container)).toBe(centredOn(LIVE, 0.6));
    // The work moves on: the map follows.
    view.rerender(<OrchestrationCanvas graph={graph} selectedId={null} onSelect={vi.fn()} source="session" liveId="task:s1:t1" />);
    expect(transform(view.container)).toBe(centredOn('task:s1:t1', 0.6));
    // Once the owner zooms, the map stays where they put it.
    await userEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    const moved = transform(view.container);
    view.rerender(<OrchestrationCanvas graph={graph} selectedId={null} onSelect={vi.fn()} source="session" liveId={LIVE} />);
    expect(transform(view.container)).toBe(moved);
  });
});
