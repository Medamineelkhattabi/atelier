import { beforeEach, describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import type { ClaudeSessionDetail } from '../api/types';
import { claudeSession } from '../features/claude/testFixtures';
import { mockFetch, renderWithProviders } from '../test/utils';
import { ClaudeSessionPage } from './ClaudeSessionPage';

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

function setup(body: ClaudeSessionDetail | { status: number; body: unknown } = detail()) {
  const fetch = mockFetch({ 'GET /api/claude-sessions/s1': body });
  renderWithProviders(
    <Routes>
      <Route path="/claude-code/:sessionId" element={<ClaudeSessionPage />} />
    </Routes>,
    { route: '/claude-code/s1' },
  );
  return fetch;
}

beforeEach(() => window.localStorage.clear());

describe('A Claude Code session', () => {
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
    expect(screen.getByRole('link', { name: 'Claude Code' })).toHaveAttribute('href', '/claude-code');
    // Atelier does not control it.
    expect(screen.queryByRole('button', { name: /Stop|Approve|Pause/ })).not.toBeInTheDocument();
    expect(screen.queryByText('Earlier steps of this long session are not shown.')).not.toBeInTheDocument();
  });

  it('shows the prompt, the reply as Markdown and each tool on one line, details on demand', async () => {
    setup();
    const timeline = await screen.findByRole('list', { name: 'Session' });
    const rows = within(timeline).getAllByRole('listitem');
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
    expect(await screen.findByText('Earlier steps of this long session are not shown.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Files changed/ })).not.toBeInTheDocument();
  });

  it('says when the session does not exist', async () => {
    setup({ status: 404, body: { detail: 'Session not found' } });
    expect(await screen.findByText('This session was not found.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'All sessions' })).toHaveAttribute('href', '/claude-code');
  });
});
