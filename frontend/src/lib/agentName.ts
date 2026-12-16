// The name the owner gives his coding agent (Settings › Account, setting `coding_agent.name`). Atelier shows it
// wherever it names the coding agent: the navigation, the sessions pages, the engine's display name. Not set:
// "Claude Code" (and "Personal coding agent" for the section). Read from GET /api/settings, shared with the
// Settings page's query, so saving the name there updates every place at once.

import { useCallback } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getSettings } from '../api/endpoints';
import { qk } from '../api/keys';
import { DEFAULT_AGENT_NAME, providerLabel } from './status';

export { DEFAULT_AGENT_NAME };

/** The section's label (navigation, list title, back link) while the owner has not named the agent. */
export const DEFAULT_SECTION_NAME = 'Personal coding agent';

/** Longest name the Account field accepts. */
export const AGENT_NAME_MAX = 60;

/** The setting as one clean line; "" when not set. */
export function cleanAgentName(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

export interface AgentNames {
  /** The name the owner chose; "" when not set. */
  custom: string;
  /** What the interface calls the coding agent: the chosen name, else "Claude Code". */
  name: string;
  /** The section's label (navigation, list title, back link): the chosen name, else "Personal coding agent". */
  section: string;
}

export function agentNames(value: unknown): AgentNames {
  const custom = cleanAgentName(value);
  return { custom, name: custom || DEFAULT_AGENT_NAME, section: custom || DEFAULT_SECTION_NAME };
}

/** The coding agent's names, from the settings (loaded once by the app shell, so the navigation does not wait). */
export function useAgentNames(): AgentNames {
  const query = useQuery({
    queryKey: qk.settings,
    queryFn: getSettings,
    staleTime: 60_000,
    select: (data) => cleanAgentName(data.values['coding_agent.name']),
  });
  return agentNames(query.data ?? '');
}

/** The coding agent's effective name: the one the owner chose, else "Claude Code". */
export function useAgentName(): string {
  return useAgentNames().name;
}

/** providerLabel with the coding agent's name for the built-in provider. */
export function useProviderLabel(): (provider: string | null | undefined) => string {
  const name = useAgentName();
  return useCallback((provider: string | null | undefined) => providerLabel(provider, name), [name]);
}
