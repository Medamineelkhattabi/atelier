import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { ProjectSessions } from './ProjectSessions';
import { claudeSession } from './testFixtures';

describe("A project's coding agent sessions", () => {
  it('lists them on the project page, the working ones marked, with a link to all of them', async () => {
    const { calls } = mockFetch({
      'GET /api/claude-sessions': {
        items: [
          claudeSession('s1', 'Fix the login', { status: 'working', lines_added: 4, lines_removed: 1 }),
          claudeSession('s2', 'Add the shop page', { status: 'idle' }),
        ],
        total: 9,
        working: 1,
        available: true,
        agent_name: '',
      },
    });
    renderWithProviders(<ProjectSessions projectId="shop" />);
    const list = await screen.findByRole('list', { name: /sessions in this project/ });
    const rows = within(list).getAllByRole('link');
    expect(rows.map((row) => row.getAttribute('href'))).toEqual(['/coding-agent/s1', '/coding-agent/s2']);
    expect(within(rows[0]!).getByText('Fix the login')).toBeInTheDocument();
    expect(screen.getByText('9 sessions · 1 working now')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /All 9 sessions/ })).toHaveAttribute('href', '/coding-agent?project=shop');
    expect(calls.find((c) => c.path === '/api/claude-sessions')?.query).toMatchObject({ project_id: 'shop', limit: '6' });
  });

  it('shows nothing when the project has no session', async () => {
    const { calls } = mockFetch({ 'GET /api/claude-sessions': { items: [], total: 0, working: 0, available: true, agent_name: '' } });
    const view = renderWithProviders(<ProjectSessions projectId="shop" />);
    await waitFor(() => expect(calls.some((c) => c.path === '/api/claude-sessions')).toBe(true));
    await waitFor(() => expect(view.container).toBeEmptyDOMElement());
  });
});
