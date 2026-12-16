// Test data for the Claude Code pages (shapes of GET /api/claude-sessions and /api/claude-sessions/{id}).

import type { ClaudeSession, ClaudeSessionList } from '../../api/types';

export function claudeSession(id: string, title: string, extra: Partial<ClaudeSession> = {}): ClaudeSession {
  return {
    id,
    title,
    folder: 'C:\\code\\shop',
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
    ...extra,
  };
}

export function sessionList(items: ClaudeSession[], extra: Partial<ClaudeSessionList> = {}): ClaudeSessionList {
  return { items, total: items.length, working: items.filter((s) => s.status === 'working').length, available: true, ...extra };
}
