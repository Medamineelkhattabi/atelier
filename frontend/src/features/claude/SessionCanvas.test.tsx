import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { TaskGraphNode } from '../../api/types';
import { SessionCanvas, actionKind, actionLines, layoutSession, plainPreview } from './SessionCanvas';
import { sessionGraph } from './testFixtures';

const names = (id: string) => (id === 'helper:Explore' ? 'Explore helper' : 'Nova');

function task(extra: Partial<TaskGraphNode> & Record<string, unknown>): TaskGraphNode {
  return { ...(sessionGraph().nodes.find((n) => n.id === 'task:s1:t2:a1') as TaskGraphNode), ...extra } as TaskGraphNode;
}

describe('the layout of a session map', () => {
  it('puts the session, then the requests in a row, each with its chain of actions, then the latest answer', () => {
    const layout = layoutSession(sessionGraph());
    const roles = layout.boxes.map((b) => [b.role, b.id]);
    expect(roles[0]).toEqual(['session', 'run:s1']);
    expect(roles.filter(([role]) => role === 'request').map(([, id]) => id)).toEqual(['task:s1:t1', 'task:s1:t2']);
    expect(roles[roles.length - 1]).toEqual(['result', 'result:s1']);
    const t2 = layout.byNode.get('task:s1:t2')!;
    const chain = ['task:s1:t2:a1', 'task:s1:t2:a2', 'task:s1:t2:a3'].map((id) => layout.byNode.get(id)!);
    // The actions hang under their request, in order, and the requests sit side by side.
    expect(chain.every((box) => box.x > t2.x && box.x < t2.x + t2.w)).toBe(true);
    expect(chain[0]!.y).toBeGreaterThan(t2.y + t2.h);
    expect(chain[1]!.y).toBeGreaterThan(chain[0]!.y);
    expect(layout.byNode.get('task:s1:t1')!.x).toBeLessThan(t2.x);
    // Connectors: the spine between requests, each step of the chain, and the live one flows.
    const live = layout.links.filter((l) => l.active).map((l) => l.id);
    expect(live).toContain('task:s1:t2:a2->task:s1:t2:a3');
    expect(layout.links.some((l) => l.kind === 'spine' && l.id === 'task:s1:t1->task:s1:t2')).toBe(true);
  });
});

describe('what an action card says', () => {
  it('knows the kind of work from the backend, else from the tool', () => {
    expect(actionKind(task({ category: 'edit', tools_used: { Bash: 1 } }))).toBe('edit');
    expect(actionKind(task({ tools_used: { Bash: 1 } }))).toBe('run');
    expect(actionKind(task({ tools_used: { mcp__github__create_issue: 1 } }))).toBe('tool');
    expect(actionKind(task({ agent_id: 'helper:Explore' }))).toBe('helper');
    expect(actionKind(task({ tools_used: { Mystery: 1 } }))).toBe('other');
  });

  it('shows the file, the command or the tool plainly', () => {
    const edit = task({ title: 'Edit app/models/user.py', files: ['app/models/user.py'] });
    expect(actionLines(edit, 'edit', names)).toEqual({ main: 'user.py', sub: 'Edited · app/models', mono: false });
    const reads = task({ title: 'Read 3 files', files: ['a/x.py', 'a/y.py', 'b/z.py'] });
    expect(actionLines(reads, 'read', names)).toEqual({ main: '3 files', sub: 'Read · x.py, y.py, z.py', mono: false });
    expect(actionLines(task({ title: 'Ran pytest -q' }), 'run', names)).toEqual({ main: 'pytest -q', sub: 'Command', mono: true });
    expect(actionLines(task({ title: 'Used browser batch (Claude Browser)' }), 'tool', names).main).toBe('browser batch');
    expect(actionLines(task({ title: 'Helper: Find the tests', agent_id: 'helper:Explore' }), 'helper', names)).toEqual({
      main: 'Find the tests',
      sub: 'Explore helper',
      mono: false,
    });
  });

  it('turns a Markdown answer into a plain preview', () => {
    expect(plainPreview('## Done\n**Fixed** the `clock` check, see [the PR](http://x).\n```py\ncode\n```')).toBe('Done Fixed the clock check, see the PR.');
  });
});

describe('the session map', () => {
  it('draws rich cards: the session with its totals, requests with their work, coloured actions, the live one', async () => {
    const onSelect = vi.fn();
    render(<SessionCanvas graph={sessionGraph()} selectedId={null} onSelect={onSelect} liveId="task:s1:t2:a3" />);
    const map = screen.getByRole('region', { name: 'Detailed map' });
    const session = within(map).getByRole('button', { name: /^Session: Fix the login bug/ });
    expect(within(session).getByText('requests')).toBeInTheDocument();
    const live = within(map).getByRole('button', { name: 'Action: Ran pytest -q. Status: Working' });
    expect(live).toHaveAttribute('data-live', 'true');
    expect(live.querySelector('[data-kind="run"]')).not.toBeNull();
    expect(within(live).getByText('pytest -q')).toBeInTheDocument();
    const request = within(map).getByRole('button', { name: /^Request 2:/ });
    expect(request.querySelector('[data-kind="edit"]')).not.toBeNull(); // the work-mix bar
    await userEvent.click(within(map).getByRole('button', { name: /^Request 1:/ }));
    expect(onSelect).toHaveBeenCalledWith('task:s1:t1');
    await userEvent.click(screen.getByRole('button', { name: 'Show the legend' }));
    expect(screen.getByRole('list', { name: 'Kinds of work' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Follow the live work' })).toBeInTheDocument();
  });

  it('shows the latest answer in green once the session is done', () => {
    const graph = sessionGraph();
    graph.nodes = graph.nodes.map((n) =>
      n.kind === 'result' ? { ...n, status: 'completed' as const, output_preview: '**All green.**' } : n.kind === 'task' ? { ...n, status: 'completed' as const } : n,
    );
    render(<SessionCanvas graph={graph} selectedId="result:s1" onSelect={() => {}} />);
    const result = screen.getByRole('button', { name: 'Latest answer. Status: Done' });
    expect(within(result).getByText('All green.')).toBeInTheDocument();
    expect(result).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('button', { name: 'Follow the live work' })).not.toBeInTheDocument();
  });
});
