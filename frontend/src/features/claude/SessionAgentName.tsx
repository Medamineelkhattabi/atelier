// The session's agent, next to the session's title: its name (e.g. "Nova", picked once per session) and a small
// "Rename" action. Renaming edits inline (Enter saves, Escape cancels); an empty name puts back the automatic one.

import { useState, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { errorMessage } from '../../api/client';
import { patchClaudeSession } from '../../api/endpoints';
import { qk } from '../../api/keys';
import type { ClaudeSession, ClaudeSessionDetail } from '../../api/types';
import { Button, Input } from '../../components/ui';
import { AgentChip, sessionAgent } from './sessionParts';

/** Longest name the platform accepts for a session's agent. */
export const SESSION_AGENT_MAX = 40;

export function SessionAgentName({ session }: { session: ClaudeSession }) {
  const queryClient = useQueryClient();
  const name = sessionAgent(session);
  // null: not editing.
  const [draft, setDraft] = useState<string | null>(null);
  const rename = useMutation({
    mutationFn: (agent: string) => patchClaudeSession(session.id, { agent }),
    onSuccess: (updated) => {
      queryClient.setQueryData<ClaudeSessionDetail>(qk.claudeSession(session.id), (old) => (old ? { ...old, session: updated } : old));
      // The list, this session and its map name the agent too.
      void queryClient.invalidateQueries({ queryKey: qk.claudeSessions });
      setDraft(null);
    },
  });

  const cancel = () => {
    setDraft(null);
    rename.reset();
  };

  if (draft === null) {
    return (
      <span className="inline-flex min-w-0 items-center gap-1">
        <AgentChip name={name} size="md" />
        <Button size="xs" variant="ghost" onClick={() => setDraft(session.agent?.trim() ? name : '')}>
          Rename
        </Button>
      </span>
    );
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (draft === null || rename.isPending) return;
    rename.mutate(draft.replace(/\s+/g, ' ').trim());
  }

  return (
    <form onSubmit={submit} className="flex min-w-0 flex-wrap items-center gap-1.5" aria-label="Rename the agent">
      <Input
        aria-label="Agent name"
        className="h-8 w-48"
        value={draft}
        maxLength={SESSION_AGENT_MAX}
        placeholder="Automatic name"
        autoFocus
        aria-invalid={rename.isError || undefined}
        onChange={(event) => {
          setDraft(event.target.value);
          if (rename.isError) rename.reset();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            cancel();
          }
        }}
      />
      <Button type="submit" size="xs" variant="primary" loading={rename.isPending}>
        Save
      </Button>
      <Button size="xs" variant="ghost" onClick={cancel} disabled={rename.isPending}>
        Cancel
      </Button>
      {rename.isError && (
        <p role="alert" className="basis-full text-xs text-red-700 dark:text-red-400">
          {errorMessage(rename.error)}
        </p>
      )}
    </form>
  );
}
