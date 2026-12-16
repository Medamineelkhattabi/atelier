import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ClaudeSession, ClaudeSessionList } from '../api/types';
import { NAV } from '../components/Layout';
import { claudeSession, sessionList } from '../features/claude/testFixtures';
import { ProjectProvider } from '../features/projects/ProjectContext';
import { project } from '../features/work/testFixtures';
import { mockFetch, renderWithProviders, type RecordedCall } from '../test/utils';
import { ClaudeCodePage } from './ClaudeCodePage';

function setup(items: ClaudeSession[], { route = '/claude-code', extra = {} as Partial<ClaudeSessionList> } = {}) {
  const fetch = mockFetch({
    'GET /api/projects': { items: [project('alpha', 'Alpha')] },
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

describe('Claude Code sessions', () => {
  it('is in the Work navigation, right after My Work', () => {
    const work = NAV.find((group) => group.section === 'Work')!.items;
    expect(work.map((item) => item.label)).toEqual(['Home', 'Live Workspace', 'My Work', 'Claude Code', 'Approvals']);
    expect(work.find((item) => item.label === 'Claude Code')).toMatchObject({ to: '/claude-code', hint: 'Your Claude Code sessions, as they happen' });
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
    expect(await screen.findByRole('heading', { level: 1, name: 'Claude Code' })).toBeInTheDocument();
    expect(screen.getByText('Every session you start in Claude Code, read-only.')).toBeInTheDocument();

    const link = await screen.findByRole('link', { name: 'Fix the login bug' });
    expect(link).toHaveAttribute('href', '/claude-code/s1');
    const first = link.closest('li')!;
    expect(within(first).getByText('Working')).toBeInTheDocument();
    expect(within(first).getByText('Terminal')).toBeInTheDocument();
    expect(within(first).getByText('Alpha')).toBeInTheDocument();
    expect(within(first).getByText('Now add a test for the expired session')).toBeInTheDocument();
    expect(within(first).getByText('+12')).toBeInTheDocument();
    expect(within(first).getByText('−3')).toBeInTheDocument();

    const second = screen.getByRole('link', { name: 'Write the README' }).closest('li')!;
    expect(screen.getByRole('link', { name: 'Write the README' })).toHaveAttribute('href', '/claude-code/s2');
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
    const { calls } = setup([claudeSession('s1', 'Fix the login bug')], { route: '/claude-code?project=alpha' });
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
    expect(await screen.findByText('No Claude Code session yet.')).toBeInTheDocument();
  });

  it("says when Claude Code's sessions folder is missing", async () => {
    setup([], { extra: { available: false } });
    expect(await screen.findByText("Claude Code's sessions folder was not found on this PC.")).toBeInTheDocument();
    expect(screen.queryByText('No Claude Code session yet.')).not.toBeInTheDocument();
  });

  it('offers to clear a search that matches nothing', async () => {
    setup([], { route: '/claude-code?q=zzz' });
    expect(await screen.findByText('No session matches')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Clear the search' }));
    expect(await screen.findByText('No Claude Code session yet.')).toBeInTheDocument();
    expect(screen.getByLabelText('Search sessions')).toHaveValue('');
  });
});
