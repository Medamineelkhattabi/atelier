import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLocation } from 'react-router-dom';
import type { ClaudeSession, ClaudeSessionList } from '../api/types';
import { AppRoutes } from '../App';
import { NAV, Sidebar } from '../components/Layout';
import { AuthProvider } from '../auth/AuthProvider';
import { LiveTimer, activityText, formatElapsed } from '../features/claude/sessionParts';
import { claudeSession, sessionList } from '../features/claude/testFixtures';
import { ProjectProvider } from '../features/projects/ProjectContext';
import { project } from '../features/work/testFixtures';
import { mockFetch, renderWithProviders, type RecordedCall } from '../test/utils';
import { ClaudeCodePage } from './ClaudeCodePage';

// The app's routes without the real shell (sign-in, live stream): the selected project and the page only.
vi.mock('../components/Layout', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../components/Layout')>();
  const { createElement } = await import('react');
  const { Outlet } = await import('react-router-dom');
  const { ProjectProvider: Projects } = await import('../features/projects/ProjectContext');
  return { ...actual, Layout: () => createElement(Projects, null, createElement(Outlet)) };
});

function Where() {
  const location = useLocation();
  return <p data-testid="where">{`${location.pathname}${location.search}`}</p>;
}

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

const BRAND = 'Ada personal AI agent';

function setup(items: ClaudeSession[], { route = '/coding-agent', extra = {} as Partial<ClaudeSessionList>, agentName = '' } = {}) {
  const fetch = mockFetch({
    'GET /api/projects': { items: [project('alpha', 'Alpha')] },
    'GET /api/settings': { values: { 'coding_agent.name': agentName } },
    'GET /api/claude-sessions': (call: RecordedCall) => {
      const offset = Number(call.query.offset ?? 0);
      const limit = Number(call.query.limit ?? 50);
      return { body: { ...sessionList(items, extra), items: items.slice(offset, offset + limit) } };
    },
  });
  renderWithProviders(
    <ProjectProvider>
      <ClaudeCodePage />
    </ProjectProvider>,
    { route },
  );
  return fetch;
}

const listCalls = (calls: RecordedCall[]) => calls.filter((c) => c.method === 'GET' && c.path === '/api/claude-sessions');

beforeEach(() => window.localStorage.clear());

describe('Personal coding agent: sessions', () => {
  it('is in the Work navigation, right after My Work', () => {
    const work = NAV.find((group) => group.section === 'Work')!.items;
    expect(work.map((item) => item.label)).toEqual(['Home', 'Live Workspace', 'My Work', 'Personal coding agent', 'Approvals']);
    expect(work.find((item) => item.label === 'Personal coding agent')).toMatchObject({
      to: '/coding-agent',
      badge: 'claude',
      hint: "Your coding agent's sessions (Claude Code), as they happen",
    });
  });

  it('keeps the former address working: /claude-code leads to /coding-agent, with its search', async () => {
    mockFetch({ 'GET /api/projects': { items: [] }, 'GET /api/claude-sessions': sessionList([claudeSession('s1', 'Fix the login bug')]) });
    renderWithProviders(
      <>
        <AppRoutes />
        <Where />
      </>,
      { route: '/claude-code?q=login' },
    );
    expect(await screen.findByRole('heading', { level: 1, name: 'Personal coding agent' })).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/coding-agent?q=login');
    expect(await screen.findByRole('link', { name: 'Fix the login bug' })).toHaveAttribute('href', '/coding-agent/s1');
  });

  it('lists each session with its status, source, place, last prompt, lines changed and a link', async () => {
    setup([
      claudeSession('s1', 'Fix the login bug', {
        status: 'working',
        source: 'terminal',
        project_id: 'alpha',
        project_name: 'Alpha',
        last_prompt: 'Now add a test\nfor the expired session',
        lines_added: 12,
        lines_removed: 3,
      }),
      claudeSession('s2', 'Write the README', { folder: 'C:\\code\\notes' }),
    ]);
    expect(await screen.findByRole('heading', { level: 1, name: 'Personal coding agent' })).toBeInTheDocument();
    expect(screen.getByText('Every session of your coding agent, as it happens. Read-only.')).toBeInTheDocument();

    const link = await screen.findByRole('link', { name: 'Fix the login bug' });
    expect(link).toHaveAttribute('href', '/coding-agent/s1');
    const first = link.closest('li')!;
    expect(within(first).getByText('Working')).toBeInTheDocument();
    expect(within(first).getByText('Terminal')).toBeInTheDocument();
    expect(within(first).getByText('Alpha')).toBeInTheDocument();
    expect(within(first).getByText('Now add a test for the expired session')).toBeInTheDocument();
    expect(within(first).getByText('+12')).toBeInTheDocument();
    expect(within(first).getByText('−3')).toBeInTheDocument();

    const second = screen.getByRole('link', { name: 'Write the README' }).closest('li')!;
    expect(screen.getByRole('link', { name: 'Write the README' })).toHaveAttribute('href', '/coding-agent/s2');
    expect(within(second).getByText('Idle')).toBeInTheDocument();
    expect(within(second).getByText('App')).toBeInTheDocument();
    // No project: the folder's last part. The last prompt is the title, so it is not repeated.
    expect(within(second).getByText('notes')).toBeInTheDocument();
    expect(within(second).getAllByText('Write the README')).toHaveLength(1);
    expect(within(second).queryByText(/^\+/)).not.toBeInTheDocument();
    expect(within(second).getByText('5 min ago')).toBeInTheDocument();
    expect(screen.getByText('2 sessions')).toBeInTheDocument();
  });

  it('passes the search and the selected project to the server', async () => {
    const { calls } = setup([claudeSession('s1', 'Fix the login bug')], { route: '/coding-agent?project=alpha' });
    await screen.findByRole('link', { name: 'Fix the login bug' });
    expect(listCalls(calls)[0]?.query).toMatchObject({ project_id: 'alpha', limit: '50', offset: '0' });

    await userEvent.type(screen.getByLabelText('Search sessions'), 'login');
    await vi.waitFor(() => expect(listCalls(calls).at(-1)?.query).toMatchObject({ project_id: 'alpha', q: 'login' }));
  });

  it('loads more with an offset', async () => {
    const many = Array.from({ length: 60 }, (_, i) => claudeSession(`s${i}`, `Session number ${i}`));
    const { calls } = setup(many);
    expect(await screen.findByText('60 sessions, showing the newest 50')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await vi.waitFor(() => expect(screen.getAllByRole('link', { name: /^Session number/ })).toHaveLength(60));
    expect(listCalls(calls).at(-1)?.query).toMatchObject({ offset: '50', limit: '50' });
    expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument();
  });

  it('says when there is no session yet', async () => {
    setup([]);
    expect(await screen.findByText('No session yet.')).toBeInTheDocument();
  });

  it("says when Claude Code's sessions folder is missing", async () => {
    setup([], { extra: { available: false } });
    expect(await screen.findByText("Your coding agent's sessions folder was not found on this PC.")).toBeInTheDocument();
    expect(screen.queryByText('No session yet.')).not.toBeInTheDocument();
  });

  it('offers to clear a search that matches nothing', async () => {
    setup([], { route: '/coding-agent?q=zzz' });
    expect(await screen.findByText('No session matches')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Clear the search' }));
    expect(await screen.findByText('No session yet.')).toBeInTheDocument();
    expect(screen.getByLabelText('Search sessions')).toHaveValue('');
  });

  it('shows the working sessions first under "Live now", with what each is doing and for how long', async () => {
    setup([
      claudeSession('s1', 'Fix the login bug', { status: 'working', activity: { state: 'tool', text: 'Edit app/login.py', since: ago(125) } }),
      claudeSession('s3', 'Add a CSV export', { status: 'working', activity: { state: 'thinking', text: '', since: ago(8) } }),
      claudeSession('s5', 'Explain the cache', { status: 'working', activity: { state: 'answered', text: 'It keeps   the last 50\nresults', since: null } }),
      claudeSession('s2', 'Write the README', { folder: 'C:\\code\\notes' }),
    ]);
    const live = await screen.findByRole('region', { name: 'Live now' });
    const rows = within(live).getAllByRole('listitem');
    expect(rows.map((row) => within(row).getByRole('link').textContent)).toEqual(['Fix the login bug', 'Add a CSV export', 'Explain the cache']);
    expect(within(rows[0]!).getByText('Nova · Now: Edit app/login.py')).toBeInTheDocument();
    expect(within(rows[0]!).getByTitle('Time on this activity')).toHaveTextContent(/^2 min 0[5-9] s$/);
    expect(within(rows[1]!).getByText('Nova · Thinking…')).toBeInTheDocument();
    expect(within(rows[1]!).getByTitle('Time on this activity')).toHaveTextContent(/^\d+ s$/);
    expect(within(rows[2]!).getByText('Nova · Answered: It keeps the last 50 results')).toBeInTheDocument();
    expect(within(rows[2]!).queryByTitle('Time on this activity')).not.toBeInTheDocument();
    // Idle sessions are not live.
    const notes = screen.getByRole('region', { name: 'notes' });
    expect(within(notes).queryByText(/Now:/)).not.toBeInTheDocument();
  });

  it('groups the other sessions by project or folder, newest first, without repeating the live ones', async () => {
    setup([
      claudeSession('s1', 'Fix the login bug', { status: 'working', project_id: 'alpha', project_name: 'Alpha' }),
      claudeSession('s2', 'Write the README', { folder: 'C:\\code\\notes' }),
      claudeSession('s3', 'Add a CSV export', { project_id: 'alpha', project_name: 'Alpha' }),
      claudeSession('s4', 'Plan the notes', { folder: 'C:\\code\\notes' }),
      claudeSession('s6', 'Try something', { folder: null, group: 'Other folders' }),
    ]);
    await screen.findByRole('region', { name: 'Live now' });
    const sections = screen.getAllByRole('region').map((region) => region.getAttribute('aria-labelledby') && document.getElementById(region.getAttribute('aria-labelledby')!)?.textContent);
    expect(sections).toEqual(['Live now', 'notes', 'Alpha', 'Other folders']);
    const titles = (name: string) => within(screen.getByRole('region', { name })).getAllByRole('link').map((link) => link.textContent);
    expect(titles('notes')).toEqual(['Write the README', 'Plan the notes']);
    expect(titles('Alpha')).toEqual(['Add a CSV export']);
    expect(titles('Other folders')).toEqual(['Try something']);
    // Each section says how many sessions it holds; the live one is listed once.
    expect(within(screen.getByRole('region', { name: 'notes' })).getByTitle('2 sessions')).toHaveTextContent('2');
    expect(screen.getAllByRole('link', { name: 'Fix the login bug' })).toHaveLength(1);
    expect(titles('Live now')).toEqual(['Fix the login bug']);
  });
});

describe('Personal coding agent: sessions working in other projects', () => {
  it('shows every session at work, even while the page shows one project', async () => {
    const pay = claudeSession('p1', 'Sort the pay files', { status: 'working', project_id: null, folder: 'C:\\work\\pay', group: 'pay' });
    const alpha = claudeSession('a1', 'Fix the login bug', { status: 'working', project_id: 'alpha', project_name: 'Alpha' });
    setup([claudeSession('a2', 'Add a CSV export', { project_id: 'alpha', project_name: 'Alpha' })], {
      route: '/coding-agent?project=alpha',
      extra: { live: [pay, alpha] },
    });
    const live = await screen.findByRole('region', { name: 'Live now, in all projects' });
    expect(within(live).getAllByRole('link').map((link) => link.textContent)).toEqual(['Sort the pay files', 'Fix the login bug']);
    expect(within(screen.getByRole('region', { name: 'Alpha' })).getAllByRole('link').map((link) => link.textContent)).toEqual(['Add a CSV export']);
  });

  it('shows them even when the selected project has no session', async () => {
    const pay = claudeSession('p1', 'Sort the pay files', { status: 'working', project_id: null, folder: 'C:\\work\\pay' });
    setup([], { route: '/coding-agent?project=alpha', extra: { live: [pay] } });
    const live = await screen.findByRole('region', { name: 'Live now, in all projects' });
    expect(within(live).getByRole('link')).toHaveTextContent('Sort the pay files');
    expect(screen.queryByText('No session yet.')).not.toBeInTheDocument();
  });
});

describe("Personal coding agent: the agent's names", () => {
  function renderNav(agentName: string) {
    mockFetch({
      'GET /api/auth/state': { has_owner: true, authenticated: true, username: 'owner', csrf_token: 'c' },
      'GET /api/settings': { values: { 'coding_agent.name': agentName } },
    });
    renderWithProviders(
      <AuthProvider>
        <Sidebar pending={0} working={0} stream="open" />
      </AuthProvider>,
    );
  }

  it('names the navigation item after the coding agent once the owner named it', async () => {
    renderNav(BRAND);
    const link = await screen.findByRole('link', { name: BRAND });
    expect(link).toHaveAttribute('href', '/coding-agent');
    expect(link).toHaveAttribute('title', `Every session of ${BRAND}, as it happens`);
    expect(screen.queryByRole('link', { name: 'Personal coding agent' })).not.toBeInTheDocument();
  });

  it('keeps "Personal coding agent" in the navigation while it is not named', async () => {
    renderNav('');
    const link = await screen.findByRole('link', { name: 'Personal coding agent' });
    expect(link).toHaveAttribute('href', '/coding-agent');
    expect(link).toHaveAttribute('title', "Your coding agent's sessions (Claude Code), as they happen");
  });

  it('titles the list page with the name, and says whose sessions they are', async () => {
    setup([claudeSession('s1', 'Fix the login bug')], { agentName: BRAND });
    expect(await screen.findByRole('heading', { level: 1, name: BRAND })).toBeInTheDocument();
    expect(screen.getByText(`Every session of ${BRAND}, as it happens. Read-only.`)).toBeInTheDocument();
    expect(document.title).toBe(`${BRAND} · Atelier`);
  });

  it("shows each session's own agent as a chip before its title, and with what it is doing", async () => {
    setup([
      claudeSession('s1', 'Fix the login bug', { status: 'working', agent: 'Orion', activity: { state: 'tool', text: 'Ran pytest -q', since: ago(5) } }),
      claudeSession('s2', 'Write the README', { folder: 'C:\\code\\notes', agent: 'Lyra' }),
    ]);
    const live = await screen.findByRole('region', { name: 'Live now' });
    const orion = within(live).getByTitle('Agent of this session: Orion');
    expect(orion).toHaveTextContent('OOrion');
    // Before the title, outside the link (the link stays the session's title).
    expect(orion.compareDocumentPosition(within(live).getByRole('link', { name: 'Fix the login bug' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(live).getByText('Orion · Now: Ran pytest -q')).toBeInTheDocument();
    const notes = screen.getByRole('region', { name: 'notes' });
    expect(within(notes).getByTitle('Agent of this session: Lyra')).toHaveTextContent('Lyra');
    // No session's agent is called "Claude Code".
    for (const row of screen.getAllByRole('listitem')) expect(row).not.toHaveTextContent('Claude Code');
  });
});

describe('Personal coding agent: live parts', () => {
  afterEach(() => vi.useRealTimers());

  it('words the activity and the elapsed time', () => {
    expect(activityText({ state: 'tool', text: 'Ran pytest -q', since: null })).toBe('Now: Ran pytest -q');
    expect(activityText({ state: 'thinking', text: 'anything', since: null })).toBe('Thinking…');
    expect(activityText({ state: 'answered', text: 'Done.', since: null })).toBe('Answered: Done.');
    expect(formatElapsed(12.7)).toBe('12 s');
    expect(formatElapsed(185)).toBe('3 min 05 s');
    expect(formatElapsed(3900)).toBe('1 h 05 min');
  });

  it('ticks the timer every second', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T10:00:12Z'));
    render(<LiveTimer since="2026-12-16T10:00:00Z" />);
    expect(screen.getByTitle('Time on this activity')).toHaveTextContent('12 s');
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByTitle('Time on this activity')).toHaveTextContent('13 s');
  });
});
