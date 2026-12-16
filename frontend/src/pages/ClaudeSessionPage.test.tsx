import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes, useLocation } from 'react-router-dom';
import type { ClaudeSessionDetail, ClaudeSessionGraph, ClaudeSessionItem } from '../api/types';
import { AppRoutes } from '../App';
import { claudeSession, sessionGraph } from '../features/claude/testFixtures';
import { mockFetch, renderWithProviders } from '../test/utils';
import { ClaudeSessionPage, SESSION_VIEW_STORAGE_KEY, groupByRequest, liveNodeOf } from './ClaudeSessionPage';

// The app's routes without the real shell (sign-in, live stream).
vi.mock('../components/Layout', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../components/Layout')>();
  const { createElement } = await import('react');
  const { Outlet } = await import('react-router-dom');
  const { ProjectProvider } = await import('../features/projects/ProjectContext');
  return { ...actual, Layout: () => createElement(ProjectProvider, null, createElement(Outlet)) };
});

function Where() {
  const location = useLocation();
  return <p data-testid="where">{location.pathname}</p>;
}

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

function detail(extra: Partial<ClaudeSessionDetail> = {}): ClaudeSessionDetail {
  return {
    session: claudeSession('s1', 'Fix the login bug', {
      status: 'working',
      source: 'terminal',
      project_id: 'alpha',
      project_name: 'Alpha',
      folder: 'C:\\code\\shop',
      lines_added: 12,
      lines_removed: 3,
    }),
    items: [
      { kind: 'prompt', text: 'Fix the login bug please', at: '2026-12-16T09:00:00+00:00' },
      {
        kind: 'tool',
        id: 't1',
        name: 'Edit',
        summary: 'Edit backend/app.py',
        input: { file_path: 'backend/app.py', old_string: 'a', new_string: 'b' },
        output: 'The file was updated',
        is_error: false,
        at: null,
      },
      { kind: 'tool', id: 't2', name: 'Bash', summary: 'Run npm test', input: { command: 'npm test' }, output: '1 test failed', is_error: true, at: null },
      { kind: 'reply', text: 'Done: **tests pass** now.', at: '2026-12-16T09:05:00+00:00' },
    ],
    truncated: false,
    files_changed: ['backend/app.py', 'backend/tests/test_app.py'],
    ...extra,
  };
}

function setup(body: ClaudeSessionDetail | { status: number; body: unknown } = detail(), graph: ClaudeSessionGraph = sessionGraph()) {
  const fetch = mockFetch({ 'GET /api/claude-sessions/s1': body, 'GET /api/claude-sessions/s1/graph': graph });
  renderWithProviders(
    <Routes>
      <Route path="/coding-agent/:sessionId" element={<ClaudeSessionPage />} />
    </Routes>,
    { route: '/coding-agent/s1' },
  );
  return fetch;
}

const tool = (id: string, summary: string, extra: Partial<Extract<ClaudeSessionItem, { kind: 'tool' }>> = {}): ClaudeSessionItem => ({
  kind: 'tool',
  id,
  name: 'Bash',
  summary,
  input: {},
  output: 'ok',
  is_error: false,
  at: null,
  ...extra,
});

beforeEach(() => window.localStorage.clear());

describe('A session of the personal coding agent', () => {
  it('shows the session read-only: title, badges, folder, model and lines changed', async () => {
    setup();
    expect(await screen.findByRole('heading', { level: 1, name: 'Fix the login bug' })).toBeInTheDocument();
    expect(screen.getByText('Read-only: this session runs in Claude Code, not in Atelier.')).toBeInTheDocument();
    const about = screen.getByRole('region', { name: 'About this session' });
    expect(within(about).getByText('Working')).toBeInTheDocument();
    expect(within(about).getByText('Terminal')).toBeInTheDocument();
    expect(within(about).getByText('Alpha')).toBeInTheDocument();
    expect(within(about).getByText('C:\\code\\shop')).toBeInTheDocument();
    expect(within(about).getByText(/claude-opus-5-5/)).toBeInTheDocument();
    expect(within(about).getByText('+12')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Personal coding agent' })).toHaveAttribute('href', '/coding-agent');
    // Atelier does not control it.
    expect(screen.queryByRole('button', { name: /Stop|Approve|Pause/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/Earlier steps of this long session are not shown/)).not.toBeInTheDocument();
  });

  it('keeps the former address working: /claude-code/<id> leads to /coding-agent/<id>', async () => {
    mockFetch({ 'GET /api/projects': { items: [] }, 'GET /api/claude-sessions/s1': detail() });
    renderWithProviders(
      <>
        <AppRoutes />
        <Where />
      </>,
      { route: '/claude-code/s1' },
    );
    expect(await screen.findByRole('heading', { level: 1, name: 'Fix the login bug' })).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/coding-agent/s1');
  });

  it('shows the prompt, the reply as Markdown and each tool on one line, details on demand', async () => {
    setup();
    const timeline = await screen.findByRole('list', { name: 'Session' });
    const rows = within(within(timeline).getByRole('list', { name: 'Request 1' })).getAllByRole('listitem');
    expect(rows).toHaveLength(4);
    expect(within(rows[0]!).getByText('You')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('Fix the login bug please')).toBeInTheDocument();
    expect(within(rows[3]!).getByText('Claude')).toBeInTheDocument();
    expect(within(rows[3]!).getByText('tests pass').tagName).toBe('STRONG');
    expect(within(rows[3]!).queryByText(/\*\*/)).not.toBeInTheDocument();

    const edit = within(rows[1]!).getByRole('button', { name: 'Edit backend/app.py' });
    expect(edit).toHaveAttribute('aria-expanded', 'false');
    expect(within(rows[1]!).queryByText('failed')).not.toBeInTheDocument();
    const failed = within(rows[2]!).getByRole('button', { name: 'Run npm test failed' });
    expect(within(rows[2]!).getByTitle('Failed')).toBeInTheDocument();
    expect(screen.queryByText('The file was updated')).not.toBeInTheDocument();

    await userEvent.click(edit);
    expect(edit).toHaveAttribute('aria-expanded', 'true');
    expect(within(rows[1]!).getByText(/"file_path": "backend\/app.py"/)).toBeInTheDocument();
    expect(within(rows[1]!).getByText('Output')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('The file was updated')).toBeInTheDocument();

    await userEvent.click(failed);
    expect(within(rows[2]!).getByText('Error')).toBeInTheDocument();
    expect(within(rows[2]!).getByText('1 test failed')).toBeInTheDocument();
  });

  it('lists the files changed on demand', async () => {
    setup();
    const toggle = await screen.findByRole('button', { name: 'Files changed (2)' });
    expect(screen.queryByRole('list', { name: 'Files changed' })).not.toBeInTheDocument();
    await userEvent.click(toggle);
    const files = screen.getByRole('list', { name: 'Files changed' });
    expect(within(files).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['backend/app.py', 'backend/tests/test_app.py']);
  });

  it('says when the earliest steps of a long session are left out, and hides an empty file list', async () => {
    setup(detail({ truncated: true, files_changed: [] }));
    expect(await screen.findByText('Earlier steps of this long session are not shown. Requests are counted from the first one shown.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Files changed/ })).not.toBeInTheDocument();
  });

  it('says when the session does not exist', async () => {
    setup({ status: 404, body: { detail: 'Session not found' } });
    expect(await screen.findByText('This session was not found.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'All sessions' })).toHaveAttribute('href', '/coding-agent');
  });

  it('groups the steps by request: each typed prompt starts "Request N"', async () => {
    setup(
      detail({
        items: [
          { kind: 'prompt', text: 'Find why the login fails', at: '2026-12-16T09:00:00+00:00' },
          tool('t1', 'Read app/login.py', { name: 'Read' }),
          { kind: 'reply', text: 'The token check uses the wrong clock.', at: '2026-12-16T09:01:00+00:00' },
          { kind: 'prompt', text: 'Fix it', at: '2026-12-16T09:02:00+00:00' },
          tool('t2', 'Edit app/login.py', { name: 'Edit' }),
          { kind: 'reply', text: 'Fixed.', at: '2026-12-16T09:03:00+00:00' },
        ],
      }),
    );
    const timeline = await screen.findByRole('list', { name: 'Session' });
    expect(within(timeline).getAllByRole('heading').map((h) => h.textContent)).toEqual(['Request 1', 'Request 2']);
    const first = within(timeline).getByRole('list', { name: 'Request 1' });
    const second = within(timeline).getByRole('list', { name: 'Request 2' });
    expect(within(first).getAllByRole('listitem')).toHaveLength(3);
    expect(within(first).getByText('Find why the login fails')).toBeInTheDocument();
    expect(within(first).getByRole('button', { name: 'Read app/login.py' })).toBeInTheDocument();
    expect(within(first).getByText('The token check uses the wrong clock.')).toBeInTheDocument();
    expect(within(second).getAllByRole('listitem')).toHaveLength(3);
    expect(within(second).getByText('Fix it')).toBeInTheDocument();
    expect(within(second).getByText('Fixed.')).toBeInTheDocument();
  });

  it('puts what comes before the first prompt shown (a long session cut short) under "Earlier request"', () => {
    const groups = groupByRequest([tool('t0', 'Read a.py'), { kind: 'prompt', text: 'Go on', at: null }, tool('t1', 'Edit a.py')]);
    expect(groups.map((g) => [g.number, g.entries.length])).toEqual([
      [null, 1],
      [1, 2],
    ]);
  });
});

describe('A session of the personal coding agent: "Now"', () => {
  it('says what the session is doing, for how long, and its last 5 actions with their state', async () => {
    setup(
      detail({
        session: claudeSession('s1', 'Fix the login bug', { status: 'working', activity: { state: 'tool', text: 'Ran pytest -q', since: ago(20) } }),
        items: [
          { kind: 'prompt', text: 'Fix it', at: null },
          tool('a1', 'Read app/a.py'),
          tool('a2', 'Read app/b.py'),
          tool('a3', 'Edit app/login.py'),
          tool('a4', 'Ran npm test', { is_error: true, output: '1 failed' }),
          tool('a5', 'Read app/c.py'),
          tool('a6', 'Ran pytest -q', { output: null }),
        ],
      }),
    );
    const now = await screen.findByRole('region', { name: 'Now' });
    expect(within(now).getAllByText('Ran pytest -q')).toHaveLength(2); // what it does now, and its last action
    expect(within(now).getByTitle('Time on this activity')).toHaveTextContent(/^2\d s$/);
    const rows = within(within(now).getByRole('list', { name: 'Last actions' })).getAllByRole('listitem');
    expect(rows.map((row) => row.textContent)).toEqual([
      'doneRead app/b.py',
      'doneEdit app/login.py',
      'failedRan npm test',
      'doneRead app/c.py',
      'runningRan pytest -q',
    ]);
    expect(within(rows[4]!).getByTitle('Running')).toBeInTheDocument();
    expect(within(rows[2]!).getByTitle('Failed')).toBeInTheDocument();
  });

  it('says "Thinking…" while Claude thinks', async () => {
    setup(detail({ session: claudeSession('s1', 'Fix the login bug', { status: 'working', activity: { state: 'thinking', text: '', since: ago(3) } }) }));
    expect(within(await screen.findByRole('region', { name: 'Now' })).getByText('Thinking…')).toBeInTheDocument();
  });

  it('is hidden while the session is idle', async () => {
    setup(detail({ session: claudeSession('s1', 'Fix the login bug', { status: 'idle' }) }));
    await screen.findByRole('heading', { level: 1, name: 'Fix the login bug' });
    expect(screen.queryByRole('region', { name: 'Now' })).not.toBeInTheDocument();
  });
});

describe('A session of the personal coding agent: detailed map', () => {
  it('switches to the detailed map: requests, a helper, the action chain and the latest answer, read-only', async () => {
    const { calls } = setup();
    expect(await screen.findByRole('button', { name: 'Steps' })).toHaveAttribute('aria-pressed', 'true');
    expect(calls.some((c) => c.path === '/api/claude-sessions/s1/graph')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Detailed map' }));
    const map = await screen.findByRole('region', { name: 'Detailed map' });
    expect(screen.getByRole('button', { name: 'Detailed map' })).toHaveAttribute('aria-pressed', 'true');
    expect(window.localStorage.getItem(SESSION_VIEW_STORAGE_KEY)).toBe('map');
    expect(screen.queryByRole('list', { name: 'Session' })).not.toBeInTheDocument();

    expect(within(map).getByRole('button', { name: 'Session: Fix the login bug. Claude Code. Status: Working' })).toBeInTheDocument();
    expect(within(map).getByRole('button', { name: 'Request 1: Find why the login fails. Status: Done' })).toBeInTheDocument();
    expect(within(map).getByRole('button', { name: 'Request 2: Fix it and run the tests. Status: Working' })).toBeInTheDocument();
    expect(within(map).getByRole('button', { name: 'Helper (Explore): Find the login tests. Status: Done' })).toBeInTheDocument();
    expect(within(map).getByRole('button', { name: 'Action: Read 3 files. Status: Done' })).toBeInTheDocument();
    expect(within(map).getByRole('button', { name: 'Latest answer. Status: Not ready yet' })).toBeInTheDocument();
    // The action happening now pulses.
    expect(within(map).getByRole('button', { name: 'Action: Ran pytest -q. Status: Working' })).toHaveAttribute('data-live', 'true');

    // Its details: the request and Claude's answer; nothing to act on, nothing fetched from Atelier's runs or team.
    await userEvent.click(within(map).getByRole('button', { name: /^Request 1:/ }));
    const details = await screen.findByRole('complementary');
    expect(within(details).getByRole('heading', { name: 'Request 1' })).toBeInTheDocument();
    expect(within(details).getByText('Find why the login fails for users with an expired session')).toBeInTheDocument();
    expect(within(details).getByText('wrong clock').tagName).toBe('STRONG');
    expect(within(details).queryAllByRole('link')).toHaveLength(0);
    expect(within(details).queryByRole('button', { name: /Approve|Decline|Pause|Stop|Continue|What next/ })).not.toBeInTheDocument();
    expect(calls.filter((c) => !c.path.startsWith('/api/claude-sessions/s1'))).toEqual([]);
  });

  it('says when the map leaves out the earliest requests', async () => {
    window.localStorage.setItem(SESSION_VIEW_STORAGE_KEY, 'map');
    setup(detail(), { ...sessionGraph(), truncated: true });
    // The map was the last view chosen: it opens directly.
    expect(await screen.findByRole('button', { name: 'Detailed map' })).toHaveAttribute('aria-pressed', 'true');
    expect(await screen.findByText('Earlier requests of this long session are not on the map.')).toBeInTheDocument();
  });

  it('follows the running action, else the running request', () => {
    const graph = sessionGraph();
    expect(liveNodeOf(graph)).toBe('task:s1:t2:a3');
    graph.nodes = graph.nodes.filter((n) => n.id !== 'task:s1:t2:a3');
    expect(liveNodeOf(graph)).toBe('task:s1:t2');
    graph.nodes = graph.nodes.map((n) => (n.kind === 'task' ? { ...n, status: 'completed' as const } : n));
    expect(liveNodeOf(graph)).toBeNull();
  });
});
