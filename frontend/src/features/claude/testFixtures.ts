// Test data for the personal coding agent pages (shapes of GET /api/claude-sessions, /api/claude-sessions/{id}
// and /api/claude-sessions/{id}/graph).

import type { ClaudeSession, ClaudeSessionGraph, ClaudeSessionList, GraphEdge, GraphNode, NodeUsage, TaskGraphNode } from '../../api/types';
import { folderName } from './sessionParts';

export function claudeSession(id: string, title: string, extra: Partial<ClaudeSession> = {}): ClaudeSession {
  const folder = extra.folder === undefined ? 'C:\\code\\shop' : extra.folder;
  return {
    id,
    title,
    folder,
    project_id: null,
    project_name: null,
    started_at: '2026-12-16T09:00:00+00:00',
    updated_at: new Date(Date.now() - 5 * 60_000).toISOString(),
    status: 'idle',
    source: 'desktop',
    first_prompt: title,
    last_prompt: title,
    model: 'claude-opus-5-5',
    lines_added: null,
    lines_removed: null,
    group: extra.project_name || folderName(folder) || 'Other folders',
    activity: null,
    agent: 'Nova',
    ...extra,
  };
}

export function sessionList(items: ClaudeSession[], extra: Partial<ClaudeSessionList> = {}): ClaudeSessionList {
  return { items, total: items.length, working: items.filter((s) => s.status === 'working').length, available: true, ...extra };
}

const usage = (overrides: Partial<NodeUsage> = {}): NodeUsage => ({
  input_tokens: 0,
  output_tokens: 0,
  cost_usd: 0,
  duration_s: null,
  steps: 0,
  tool_calls: 0,
  ...overrides,
});

function taskNode(id: string, overrides: Partial<TaskGraphNode>): TaskGraphNode {
  return {
    id,
    kind: 'task',
    plan_id: 'session',
    task_id: id.split(':').at(-1)!,
    parent_id: 'run:s1',
    agent_id: 'coding-agent',
    title: id,
    reason: '',
    depends_on: [],
    status: 'completed',
    attempts: 1,
    run_ids: [],
    current_run_id: null,
    input_summary: '',
    output_preview: null,
    error: null,
    started_at: null,
    finished_at: null,
    usage: usage(),
    tools_used: {},
    pending_approvals: 0,
    ...overrides,
  };
}

const edge = (source: string, target: string, kind: GraphEdge['kind'], active = false): GraphEdge => ({
  id: `${kind}:${source}->${target}`,
  source,
  target,
  kind,
  active,
});

/**
 * Session s1 (its agent: Nova), still working. Request 1 (done) started an Explore helper; request 2 (working) has a chain of three
 * actions: Read 3 files → Edit app/login.py → Ran pytest -q (running now). The latest answer is not ready yet.
 */
export function sessionGraph(): ClaudeSessionGraph {
  const t1 = 'task:s1:t1';
  const t2 = 'task:s1:t2';
  const nodes: GraphNode[] = [
    {
      id: 'run:s1',
      kind: 'root',
      run_id: 's1',
      agent_id: 'coding-agent',
      team_id: null,
      label: 'Nova',
      status: 'running',
      started_at: '2026-12-16T09:00:00+00:00',
      finished_at: null,
      usage: usage({ input_tokens: 4200, output_tokens: 900, steps: 9, tool_calls: 6 }),
      error: null,
    },
    taskNode(t1, {
      title: 'Find why the login fails',
      input_summary: 'Find why the login fails\nfor users with an expired session',
      output_preview: 'The token check uses the **wrong clock**.',
      tools_used: { Read: 4, Grep: 2, Task: 1 },
      usage: usage({ input_tokens: 2100, output_tokens: 400, duration_s: 42, steps: 5, tool_calls: 7 }),
    }),
    taskNode(`${t1}:h1`, {
      parent_id: t1,
      agent_id: 'helper:Explore',
      title: 'Find the login tests',
      output_preview: 'Tests live in tests/test_login.py.',
    }),
    taskNode(t2, {
      title: 'Fix it and run the tests',
      input_summary: 'Fix it and run the tests',
      depends_on: [t1],
      status: 'running',
      tools_used: { Read: 3, Edit: 1, Bash: 1 },
    }),
    taskNode(`${t2}:a1`, { parent_id: t2, title: 'Read 3 files', input_summary: 'app/login.py\napp/clock.py\ntests/test_login.py', tools_used: { Read: 3 } }),
    taskNode(`${t2}:a2`, { parent_id: t2, title: 'Edit app/login.py', depends_on: [`${t2}:a1`], tools_used: { Edit: 1 }, output_preview: 'The file was updated' }),
    taskNode(`${t2}:a3`, { parent_id: t2, title: 'Ran pytest -q', depends_on: [`${t2}:a2`], status: 'running', tools_used: { Bash: 1 }, input_summary: 'pytest -q' }),
    { id: 'result:s1', kind: 'result', status: 'pending', output_preview: null },
  ];
  const edges: GraphEdge[] = [
    edge('run:s1', t1, 'delegates'),
    edge(t1, `${t1}:h1`, 'delegates'),
    edge(t1, t2, 'depends_on', true),
    edge(t2, `${t2}:a1`, 'delegates'),
    edge(`${t2}:a1`, `${t2}:a2`, 'depends_on'),
    edge(`${t2}:a2`, `${t2}:a3`, 'depends_on', true),
    edge(t2, 'result:s1', 'consolidates'),
  ];
  return {
    root_run_id: 's1',
    project_id: null,
    status: 'running',
    paused: false,
    title: 'Fix the login bug',
    last_event_id: 42,
    agents: {
      'coding-agent': { name: 'Nova', responsibility: 'Your coding agent' },
      'helper:Explore': { name: 'Explore helper', responsibility: '' },
    },
    nodes,
    edges,
    truncated: false,
  };
}
