import { describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { mockFetch, renderWithProviders } from '../test/utils';
import { agentNames, useAgentNames, useProviderLabel } from './agentName';
import { providerLabel } from './status';

function Probe() {
  const names = useAgentNames();
  const label = useProviderLabel();
  return (
    <p data-testid="probe">
      {names.name}|{names.section}|{label('claude-code')}|{label('acp:gemini')}
    </p>
  );
}

describe("The coding agent's name", () => {
  it('is "Claude Code" (section "Personal coding agent") until the owner names it', () => {
    expect(agentNames('')).toEqual({ custom: '', name: 'Claude Code', section: 'Personal coding agent' });
    expect(agentNames(undefined)).toEqual({ custom: '', name: 'Claude Code', section: 'Personal coding agent' });
    expect(agentNames('  Ada personal\n AI agent ')).toEqual({
      custom: 'Ada personal AI agent',
      name: 'Ada personal AI agent',
      section: 'Ada personal AI agent',
    });
  });

  it("names the built-in engine's provider after it", () => {
    expect(providerLabel('claude-code')).toBe('Claude Code (subscription)');
    expect(providerLabel('claude-code', 'Ada personal AI agent')).toBe('Ada personal AI agent (subscription)');
    expect(providerLabel('claude-code', '  ')).toBe('Claude Code (subscription)');
    expect(providerLabel('acp:gemini', 'Ada personal AI agent')).toBe('Gemini CLI');
    expect(providerLabel('default', 'Ada personal AI agent')).toBe('Platform default');
  });

  it('is read from the settings', async () => {
    mockFetch({ 'GET /api/settings': { values: { 'coding_agent.name': 'Ada personal AI agent' } } });
    renderWithProviders(<Probe />);
    expect(await screen.findByText('Ada personal AI agent|Ada personal AI agent|Ada personal AI agent (subscription)|Gemini CLI')).toBeInTheDocument();
  });

  it("keeps today's names when it is not set, or the settings cannot be read", async () => {
    const { calls } = mockFetch({ 'GET /api/settings': { status: 500, body: { detail: 'down' } } });
    renderWithProviders(<Probe />);
    await screen.findByTestId('probe');
    await vi.waitFor(() => expect(calls.some((c) => c.path === '/api/settings')).toBe(true));
    expect(screen.getByTestId('probe')).toHaveTextContent('Claude Code|Personal coding agent|Claude Code (subscription)|Gemini CLI');
  });
});
