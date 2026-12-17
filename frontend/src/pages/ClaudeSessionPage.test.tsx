import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes, useLocation } from 'react-router-dom';
import type { ClaudeSessionChanges, ClaudeSessionDetail, ClaudeSessionGraph, ClaudeSessionItem, SentMessage, SentMessageList } from '../api/types';
import { AppRoutes } from '../App';
import { modeLine, modeWords } from '../features/claude/SessionComposer';
import { claudeSession, sessionGraph } from '../features/claude/testFixtures';
import { mockFetch, renderWithProviders, type RecordedCall } from '../test/utils';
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

const changes: ClaudeSessionChanges = {
  files: [
    {
      path: 'backend/app.py',
      added: 1,
      removed: 1,
      created: false,
      last_at: '2026-12-16T09:01:00+00:00',
      edits: [
        {
          id: 't1',
          tool: 'Edit',
          kind: 'edit',
          at: '2026-12-16T09:01:00+00:00',
          request: { text: 'Fix the login bug please', at: '2026-12-16T09:00:00+00:00' },
          helper: false,
          hunks: [{ old: 'keep\nold line', new: 'keep\nnew line', all: false }],
          added: 1,
          removed: 1,
          status: 'done',
          created: false,
          truncated: false,
          omitted: false,
        },
      ],
    },
  ],
  added: 1,
  removed: 1,
  edits: 1,
  truncated: false,
};

function setup(body: ClaudeSessionDetail | { status: number; body: unknown } = detail(), graph: ClaudeSessionGraph = sessionGraph()) {
  const fetch = mockFetch({
    'GET /api/claude-sessions/s1': body,
    'GET /api/claude-sessions/s1/graph': graph,
    'GET /api/claude-sessions/s1/changes': changes,
  });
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
    expect(screen.getByText('Read-only: this session runs in your coding agent, not in Atelier.')).toBeInTheDocument();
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
    expect(within(rows[3]!).getByText('Nova')).toBeInTheDocument();
    expect(within(rows[3]!).getByText('tests pass').tagName).toBe('STRONG');
    expect(within(rows[3]!).queryByText(/\*\*/)).not.toBeInTheDocument();

    const edit = within(rows[1]!).getByRole('button', { name: 'Edit: Edit backend/app.py' });
    expect(edit).toHaveAttribute('aria-expanded', 'false');
    expect(within(rows[1]!).queryByText('failed')).not.toBeInTheDocument();
    const failed = within(rows[2]!).getByRole('button', { name: 'Command: Run npm test failed' });
    expect(within(rows[2]!).getByTitle('Failed')).toBeInTheDocument();

    // An edit opens as a diff, its raw data one click away.
    await userEvent.click(edit);
    expect(edit).toHaveAttribute('aria-expanded', 'true');
    const diff = within(rows[1]!).getByRole('group', { name: 'Change in backend/app.py' });
    expect(diff.querySelector('del')).toHaveTextContent('a');
    expect(diff.querySelector('ins')).toHaveTextContent('b');
    expect(within(rows[1]!).getByRole('button', { name: 'Raw data' })).toBeInTheDocument();

    // A command opens like a terminal: the command, then what it printed.
    await userEvent.click(failed);
    expect(within(rows[2]!).getByText('npm test')).toBeInTheDocument();
    expect(within(rows[2]!).getByText('Error')).toBeInTheDocument();
    expect(within(rows[2]!).getByText('1 test failed')).toBeInTheDocument();
  });

  it('sums up what each request did', async () => {
    setup();
    const recap = await screen.findByLabelText('What this request did');
    expect(recap).toHaveTextContent('Changed 1 file');
    expect(recap).toHaveTextContent('1 command');
    expect(recap).toHaveTextContent('1 action failed');
    expect(recap).toHaveTextContent('5m 00s');
  });

  it('shows every change to files as diffs in the Changes view', async () => {
    setup();
    await userEvent.click(await screen.findByRole('button', { name: '2 files changed' }));
    expect(screen.getByRole('button', { name: 'Changes' })).toHaveAttribute('aria-pressed', 'true');
    const file = await screen.findByRole('region', { name: 'backend/app.py' });
    expect(within(file).getByText('For your request: “Fix the login bug please”')).toBeInTheDocument();
    const diff = within(file).getByRole('group', { name: 'Change in backend/app.py' });
    expect(diff.querySelector('del')).toHaveTextContent('old line');
    expect(diff.querySelector('ins')).toHaveTextContent('new line');
  });

  it('opens all the changes to a file from one of its edits', async () => {
    setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Edit: Edit backend/app.py' }));
    await userEvent.click(screen.getByRole('button', { name: 'All changes to this file' }));
    expect(screen.getByRole('button', { name: 'Changes' })).toHaveAttribute('aria-pressed', 'true');
    const file = await screen.findByRole('region', { name: 'backend/app.py' });
    expect(within(file).getByRole('button', { expanded: true })).toBeInTheDocument();
  });

  it("shows the session's to-do list and its progress", async () => {
    setup(
      detail({
        plan: {
          items: [
            { content: 'Read the code', status: 'completed' },
            { content: 'Fix the bug', status: 'in_progress' },
            { content: 'Run the tests', status: 'pending' },
          ],
          updated_at: null,
        },
      }),
    );
    const plan = await screen.findByRole('region', { name: 'To-do list' });
    expect(within(plan).getByText('1 of 3 done')).toBeInTheDocument();
    const steps = within(plan).getByRole('list', { name: 'Steps of the to-do list' }); // open: the session works
    expect(within(steps).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Read the code (done)',
      'Fix the bug (in progress)',
      'Run the tests (to do)',
    ]);
  });

  it("shows the agent's own summary of a request as text", async () => {
    setup(
      detail({
        items: [
          { kind: 'prompt', text: 'Ship it', at: null },
          tool('w1', 'Summed up: Shipped.', { name: 'mcp__ccd_turn__wrap_up', input: { recap: 'Shipped the fix; tests pass.' } }),
        ],
      }),
    );
    expect(await screen.findByText('Shipped the fix; tests pass.')).toBeInTheDocument();
    expect(screen.getByText("Nova's summary")).toBeInTheDocument();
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
    expect(within(first).getByRole('button', { name: 'Read: Read app/login.py' })).toBeInTheDocument();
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
    expect(within(now).getByText('Nova is running: Ran pytest -q')).toBeInTheDocument(); // what its agent does now
    expect(within(now).getByText('Ran pytest -q')).toBeInTheDocument(); // and its last action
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

  it('says "<agent> is thinking…" while its agent thinks', async () => {
    setup(detail({ session: claudeSession('s1', 'Fix the login bug', { status: 'working', activity: { state: 'thinking', text: '', since: ago(3) } }) }));
    expect(within(await screen.findByRole('region', { name: 'Now' })).getByText('Nova is thinking…')).toBeInTheDocument();
  });

  it('says what the agent answered, by its name', async () => {
    setup(detail({ session: claudeSession('s1', 'Fix the login bug', { status: 'working', agent: 'Orion', activity: { state: 'answered', text: 'All   tests\npass.', since: null } }) }));
    expect(within(await screen.findByRole('region', { name: 'Now' })).getByText('Orion answered: All tests pass.')).toBeInTheDocument();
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

    expect(within(map).getByRole('button', { name: 'Session: Fix the login bug. Nova. Status: Working' })).toBeInTheDocument();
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
    expect(calls.filter((c) => !c.path.startsWith('/api/claude-sessions/s1') && c.path !== '/api/settings')).toEqual([]);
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

// ------------------------------------------------------------------ names, renaming, sending a message

const BRAND = 'Ada personal AI agent';

function messageList(extra: Partial<SentMessageList> = {}): SentMessageList {
  return { items: [], can_send: true, reason: null, mode: 'bypassPermissions', cli_found: true, ...extra };
}

function sentMessage(extra: Partial<SentMessage> = {}): SentMessage {
  return {
    id: 'm1',
    session_id: 's1',
    text: 'Add a test',
    status: 'running',
    mode: 'bypassPermissions',
    started_at: new Date().toISOString(),
    finished_at: null,
    error: null,
    code: null,
    ...extra,
  };
}

const idle = () => detail({ session: claudeSession('s1', 'Fix the login bug', { status: 'idle' }) });

/** The page with everything it reads: the settings (the coding agent's name), the session, its map and its messages. */
function setupPage({ agentName = '', body = detail(), messages = messageList(), routes = {} as Record<string, unknown> } = {}) {
  const fetch = mockFetch({
    'GET /api/settings': { values: { 'coding_agent.name': agentName } },
    'GET /api/claude-sessions/s1': body,
    'GET /api/claude-sessions/s1/graph': sessionGraph(),
    'GET /api/claude-sessions/s1/messages': messages,
    ...routes,
  });
  renderWithProviders(
    <Routes>
      <Route path="/coding-agent/:sessionId" element={<ClaudeSessionPage />} />
    </Routes>,
    { route: '/coding-agent/s1' },
  );
  return fetch;
}

const posts = (calls: RecordedCall[], path = '/api/claude-sessions/s1/messages') => calls.filter((c) => c.method === 'POST' && c.path === path);

describe("A session of the personal coding agent: the agents' names", () => {
  it("names the section after the coding agent, and the session's replies after the session's own agent", async () => {
    setupPage({ agentName: BRAND });
    expect(await screen.findByRole('heading', { level: 1, name: 'Fix the login bug' })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: BRAND })).toHaveAttribute('href', '/coding-agent');
    expect(document.title).toBe(`Fix the login bug · ${BRAND} · Atelier`);
    expect(screen.getByText(`Read-only: this session runs in ${BRAND}, not in Atelier.`)).toBeInTheDocument();
    // The session's own agent, next to the title.
    expect(screen.getByTitle('Agent of this session: Nova')).toHaveTextContent('Nova');
    // Its replies are signed with its name, not "Claude" nor the coding agent's name.
    const reply = within(screen.getByRole('list', { name: 'Session' })).getByText('tests pass').closest('li')!;
    expect(within(reply).getByText('Nova')).toBeInTheDocument();
    expect(within(reply).queryByText(BRAND)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Message Nova')).toBeInTheDocument();
    expect(
      await screen.findByText(`Runs in ${BRAND} in this session's folder, in its own mode: approve everything. Anything it would ask you about is refused.`),
    ).toBeInTheDocument();
  });

  it('never says "Claude Code" on a session page when the names are known, in both views', async () => {
    setupPage();
    await screen.findByRole('heading', { level: 1, name: 'Fix the login bug' });
    await screen.findByText(/in its own mode/);
    expect(screen.getByRole('link', { name: 'Personal coding agent' })).toHaveAttribute('href', '/coding-agent');
    expect(screen.getByText('Read-only: this session runs in your coding agent, not in Atelier.')).toBeInTheDocument();
    expect(screen.getByText("Runs in this session's folder, in its own mode: approve everything. Anything it would ask you about is refused.")).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Now' })).getByText('Nova is working…')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('Claude Code');
    expect(document.title).not.toContain('Claude Code');

    await userEvent.click(screen.getByRole('button', { name: 'Detailed map' }));
    const map = await screen.findByRole('region', { name: 'Detailed map' });
    await userEvent.click(within(map).getByRole('button', { name: /^Session:/ }));
    const details = await screen.findByRole('complementary');
    expect(within(details).getByText('Read-only: this session runs in your coding agent, not in Atelier.')).toBeInTheDocument();
    // The message box stays under the map too.
    expect(screen.getByLabelText('Message Nova')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('Claude Code');
  });
});

describe("A session of the personal coding agent: renaming its agent", () => {
  it('renames it inline: Enter saves, then the session is read again', async () => {
    let agent = 'Nova';
    const { calls } = setupPage({
      routes: {
        'GET /api/claude-sessions/s1': () => ({ body: detail({ session: claudeSession('s1', 'Fix the login bug', { agent }) }) }),
        'PATCH /api/claude-sessions/s1': (call: RecordedCall) => {
          agent = (call.body as { agent: string }).agent;
          return { body: claudeSession('s1', 'Fix the login bug', { agent }) };
        },
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'Agent name' });
    expect(input).toHaveValue('Nova');
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute('maxLength', '40');
    const reads = calls.filter((c) => c.method === 'GET' && c.path === '/api/claude-sessions/s1').length;

    await userEvent.clear(input);
    await userEvent.type(input, '  Atlas {Enter}');
    await waitFor(() => expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ agent: 'Atlas' }));
    expect(await screen.findByTitle('Agent of this session: Atlas')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Agent name' })).not.toBeInTheDocument();
    await waitFor(() => expect(calls.filter((c) => c.method === 'GET' && c.path === '/api/claude-sessions/s1').length).toBeGreaterThan(reads));
    // Its replies and the message box follow the new name.
    expect(within(screen.getByRole('list', { name: 'Session' })).getByText('Atlas')).toBeInTheDocument();
    expect(screen.getByLabelText('Message Atlas')).toBeInTheDocument();
  });

  it('cancels with Escape or Cancel, and says why a name was refused', async () => {
    const { calls } = setupPage({
      routes: { 'PATCH /api/claude-sessions/s1': { status: 400, body: { detail: 'The name must be 1 to 40 characters on one line.' } } },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Rename' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Agent name' }), ' Prime{Escape}');
    expect(screen.queryByRole('textbox', { name: 'Agent name' })).not.toBeInTheDocument();
    expect(screen.getByTitle('Agent of this session: Nova')).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);

    await userEvent.click(screen.getByRole('button', { name: 'Rename' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('The name must be 1 to 40 characters on one line.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('The name must be 1 to 40 characters on one line.')).not.toBeInTheDocument();
    expect(screen.getByTitle('Agent of this session: Nova')).toBeInTheDocument();
  });
});

describe('A session of the personal coding agent: sending a message', () => {
  afterEach(() => vi.useRealTimers());

  it('words the mode plainly', () => {
    expect(['bypassPermissions', 'auto', 'acceptEdits', 'default', 'plan', 'dontAsk', 'somethingNew', null].map(modeWords)).toEqual([
      'approve everything',
      'auto',
      'accept edits',
      'ask first',
      'plan only',
      "don't ask",
      'its usual mode',
      'its usual mode',
    ]);
    expect(modeLine('acceptEdits')).toBe("Runs in this session's folder, in its own mode: accept edits. Anything it would ask you about is refused.");
    expect(modeLine(null, BRAND)).toBe(`Runs in ${BRAND} in this session's folder, in its own mode: its usual mode. Anything it would ask you about is refused.`);
  });

  it('sends the text, clears the box, shows it running (the steps refresh meanwhile), then done', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    let state = messageList();
    const { calls } = setupPage({
      body: idle(),
      routes: {
        'GET /api/claude-sessions/s1/messages': () => ({ body: state }),
        'POST /api/claude-sessions/s1/messages': (call: RecordedCall) => {
          const message = sentMessage({ text: (call.body as { text: string }).text });
          state = { ...state, items: [message], can_send: false, reason: 'A message is already running in this session.' };
          return { status: 202, body: message };
        },
      },
    });
    const box = await screen.findByLabelText('Message Nova');
    expect(box).toHaveAttribute('placeholder', 'Send a message to this session…');
    await screen.findByText(/in its own mode: approve everything/);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled(); // nothing typed yet

    await user.type(box, '  Add a test for the expired session ');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(posts(calls)[0]?.body).toEqual({ text: 'Add a test for the expired session' }));
    expect(await screen.findByText('Running in Nova…')).toBeInTheDocument();
    expect(box).toHaveValue('');

    // While it runs, the idle session is read again like a working one.
    const reads = () => calls.filter((c) => c.method === 'GET' && c.path === '/api/claude-sessions/s1').length;
    const before = reads();
    await act(() => vi.advanceTimersByTimeAsync(3_100));
    expect(reads()).toBeGreaterThan(before);

    state = { ...state, items: [{ ...state.items[0]!, status: 'done', finished_at: new Date().toISOString() }], can_send: true, reason: null };
    await act(() => vi.advanceTimersByTimeAsync(2_100));
    expect(await screen.findByText('Done')).toBeInTheDocument();
    expect(screen.queryByText('Running in Nova…')).not.toBeInTheDocument();
  });

  it('disables Send and says why when a message cannot be sent now', async () => {
    const reason = 'This session is working right now. Send your message when it is idle.';
    const { calls } = setupPage({ body: idle(), messages: messageList({ can_send: false, reason, mode: 'plan' }) });
    expect(await screen.findByText(reason)).toBeInTheDocument();
    expect(screen.getByText(/in its own mode: plan only\./)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Message Nova'), 'Hello');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    await userEvent.keyboard('{Control>}{Enter}{/Control}');
    expect(posts(calls)).toHaveLength(0);
  });

  it("sends with Ctrl+Enter, and shows the server's reason when it refuses (409)", async () => {
    const detail409 = 'This session started working. Send your message when it is idle.';
    const { calls } = setupPage({ body: idle(), routes: { 'POST /api/claude-sessions/s1/messages': { status: 409, body: { detail: detail409 } } } });
    const box = await screen.findByLabelText('Message Nova');
    await screen.findByText(/in its own mode/);
    await userEvent.type(box, 'Run the tests');
    await userEvent.keyboard('{Control>}{Enter}{/Control}');
    await waitFor(() => expect(posts(calls)[0]?.body).toEqual({ text: 'Run the tests' }));
    expect(await screen.findByText(detail409)).toBeInTheDocument();
    expect(box).toHaveValue('Run the tests');
  });

  it('shows why a message failed', async () => {
    const failed = sentMessage({ status: 'failed', code: 'usage_limit', error: 'Your Claude plan’s usage limit was reached.' });
    setupPage({ body: idle(), routes: { 'POST /api/claude-sessions/s1/messages': { status: 202, body: failed } } });
    await screen.findByText(/in its own mode/);
    await userEvent.type(screen.getByLabelText('Message Nova'), 'Go on');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Your Claude plan’s usage limit was reached.')).toBeInTheDocument();
  });

  it('asks to sign in once when Claude Code is signed out, and opens the sign-in window', async () => {
    let posted = false;
    const failed = sentMessage({ status: 'failed', code: 'not_signed_in', error: 'Not logged in', finished_at: new Date().toISOString() });
    const { calls } = setupPage({
      body: idle(),
      routes: {
        'GET /api/claude-sessions/s1/messages': () => ({ body: messageList({ items: posted ? [failed] : [] }) }),
        'POST /api/claude-sessions/s1/messages': () => {
          posted = true;
          return { status: 202, body: failed };
        },
        'POST /api/claude-sessions/sign-in': { opened: true, reason: '', command: 'claude /login' },
      },
    });
    await screen.findByText(/in its own mode/);
    await userEvent.type(screen.getByLabelText('Message Nova'), 'Go on');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Sign in once with your Claude account so messages can run.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Finish the sign-in in the window that opened, then send again.')).toBeInTheDocument();
    expect(posts(calls, '/api/claude-sessions/sign-in')).toHaveLength(1);
  });

  it('gives the command to run when the sign-in window cannot be opened', async () => {
    const failed = sentMessage({ status: 'failed', code: 'not_signed_in', error: 'Not logged in' });
    setupPage({
      body: idle(),
      routes: {
        'POST /api/claude-sessions/s1/messages': { status: 202, body: failed },
        'POST /api/claude-sessions/sign-in': { opened: false, reason: 'No window can be opened on this computer.', command: 'claude /login' },
      },
    });
    await screen.findByText(/in its own mode/);
    await userEvent.type(screen.getByLabelText('Message Nova'), 'Go on');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('No window can be opened on this computer.')).toBeInTheDocument();
    expect(screen.getByText('claude /login')).toBeInTheDocument();
    expect(screen.queryByText('Finish the sign-in in the window that opened, then send again.')).not.toBeInTheDocument();
  });
});
