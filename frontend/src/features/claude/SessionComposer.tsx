// Send a message into a session, like a chat box under its steps. The message runs in Claude Code, in the
// session's folder and its own permission mode; anything it would ask the owner about is refused. Its reply then
// appears in the session itself (read from the session file). While a message runs, its state is read every 2 s.

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, CircleX, LoaderCircle, Send } from 'lucide-react';
import { errorMessage } from '../../api/client';
import { listSessionMessages, openSessionsSignIn, sendSessionMessage } from '../../api/endpoints';
import { qk } from '../../api/keys';
import type { SentMessage, SentMessageList } from '../../api/types';
import { Button, CopyButton, ErrorState, Textarea } from '../../components/ui';
import { parseTs } from '../../lib/format';

/** How often a running message's state is read. */
export const MESSAGE_POLL_MS = 2_000;
/** How often Atelier checks again whether a message can be sent, while it cannot. */
const CAN_SEND_POLL_MS = 5_000;

const MODE_WORDS: Record<string, string> = {
  bypassPermissions: 'approve everything',
  auto: 'auto',
  acceptEdits: 'accept edits',
  default: 'ask first',
  plan: 'plan only',
  dontAsk: "don't ask",
};

/** A session's permission mode in plain words. */
export function modeWords(mode: string | null | undefined): string {
  return (mode && MODE_WORDS[mode]) || 'its usual mode';
}

/** The line under the box: where and how the message runs. `brand`: the coding agent's name, when the owner chose one. */
export function modeLine(mode: string | null | undefined, brand = ''): string {
  const where = brand ? `Runs in ${brand} in this session's folder` : "Runs in this session's folder";
  return `${where}, in its own mode: ${modeWords(mode)}. Anything it would ask you about is refused.`;
}

function newest(items: SentMessage[]): SentMessage | undefined {
  const time = (m: SentMessage) => parseTs(m.started_at)?.getTime() ?? 0;
  return items.reduce<SentMessage | undefined>((best, m) => (!best || time(m) >= time(best) ? m : best), undefined);
}

/** The messages sent into a session, refreshed while one runs; `running`: a message is running now. When it
 * finishes, the session and its map are read again so its reply shows at once. */
export function useSessionMessages(sessionId: string) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: qk.claudeSessionMessages(sessionId),
    queryFn: () => listSessionMessages(sessionId),
    enabled: !!sessionId,
    refetchInterval: (q) => {
      const data = q.state.data;
      if (data?.items.some((m) => m.status === 'running')) return MESSAGE_POLL_MS;
      return data && !data.can_send && data.cli_found ? CAN_SEND_POLL_MS : false;
    },
  });
  const running = !!query.data?.items.some((m) => m.status === 'running');
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) {
      void queryClient.invalidateQueries({ queryKey: qk.claudeSession(sessionId) });
      void queryClient.invalidateQueries({ queryKey: qk.claudeSessionGraph(sessionId) });
    }
    wasRunning.current = running;
  }, [running, sessionId, queryClient]);
  return { query, running };
}

export function SessionComposer({
  sessionId,
  agent,
  brand,
  messages,
}: {
  sessionId: string;
  /** The session's agent ("Nova"). */
  agent: string;
  /** The coding agent's name the owner chose ("" when not set). */
  brand: string;
  messages: ReturnType<typeof useSessionMessages>['query'];
}) {
  const queryClient = useQueryClient();
  const boxId = useId();
  const [text, setText] = useState('');
  const [sentId, setSentId] = useState<string | null>(null);
  const send = useMutation({
    mutationFn: (message: string) => sendSessionMessage(sessionId, message),
    onSuccess: (message, sent) => {
      // Clear the box only if it still holds what was sent: text typed meanwhile stays.
      setText((current) => (current.trim() === sent.trim() ? '' : current));
      setSentId(message.id);
      queryClient.setQueryData<SentMessageList>(qk.claudeSessionMessages(sessionId), (old) =>
        old ? { ...old, items: [...old.items.filter((m) => m.id !== message.id), message] } : old,
      );
      void queryClient.invalidateQueries({ queryKey: qk.claudeSessionMessages(sessionId) });
      // The session starts working: read it again now rather than at its next refresh.
      void queryClient.invalidateQueries({ queryKey: qk.claudeSession(sessionId) });
    },
  });

  const data = messages.data;
  const items = data?.items ?? [];
  // The message sent from this page; else one still running (sent before the page was opened).
  const shown =
    (sentId ? (items.find((m) => m.id === sentId) ?? (send.data?.id === sentId ? send.data : undefined)) : undefined) ??
    newest(items.filter((m) => m.status === 'running'));
  const canSend = !!data?.can_send;
  const ready = canSend && text.trim().length > 0 && !send.isPending;

  function submit(event?: FormEvent) {
    event?.preventDefault();
    if (!ready) return;
    send.mutate(text.trim());
  }

  return (
    <section aria-label="Send a message" className="space-y-2">
      {shown && <MessageState message={shown} agent={agent} />}
      <form onSubmit={submit} className="space-y-2 rounded-lg border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
        <label htmlFor={boxId} className="block text-xs font-medium text-zinc-600 dark:text-zinc-300">
          Message {agent}
        </label>
        <Textarea
          id={boxId}
          rows={3}
          className="min-h-[4.5rem] resize-y"
          placeholder="Send a message to this session…"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            if (send.isError) send.reset();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              submit();
            }
          }}
        />
        {send.isError && (
          <p role="alert" className="text-xs text-red-700 dark:text-red-400">
            {errorMessage(send.error)}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {messages.isError ? (
            <p className="min-w-0 flex-1 truncate text-xs text-zinc-500 dark:text-zinc-400" title={errorMessage(messages.error)}>
              Sending is not available: {errorMessage(messages.error)}
            </p>
          ) : (
            data &&
            !canSend && (
              <p className="min-w-0 flex-1 truncate text-xs text-zinc-500 dark:text-zinc-400" title={data.reason ?? undefined}>
                {data.reason || 'A message cannot be sent to this session now.'}
              </p>
            )
          )}
          <Button type="submit" variant="primary" icon={<Send className="h-4 w-4" />} loading={send.isPending} disabled={!ready} title="Send (Ctrl+Enter)">
            Send
          </Button>
        </div>
      </form>
      {data && <p className="text-xs text-zinc-500 dark:text-zinc-400">{modeLine(data.mode, brand)}</p>}
    </section>
  );
}

function MessageState({ message, agent }: { message: SentMessage; agent: string }) {
  if (message.status === 'running') {
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-blue-800 dark:text-blue-300">
        <LoaderCircle className="h-4 w-4 shrink-0 animate-spin" aria-hidden />
        Running in {agent}…
      </p>
    );
  }
  if (message.status === 'done') {
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-emerald-800 dark:text-emerald-300">
        <Check className="h-4 w-4 shrink-0" aria-hidden />
        Done
      </p>
    );
  }
  if (message.code === 'not_signed_in') return <SignInNeeded />;
  return (
    <p role="alert" className="flex items-start gap-2 text-sm text-red-700 dark:text-red-400">
      <CircleX className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      <span className="min-w-0 whitespace-pre-wrap break-words">{message.error || 'The message failed.'}</span>
    </p>
  );
}

/** The owner's own Claude Code is signed out: one click opens Anthropic's sign-in window on this computer. */
function SignInNeeded() {
  const open = useMutation({ mutationFn: openSessionsSignIn });
  const result = open.data;
  return (
    <div role="alert" className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100">
      <p className="font-medium">Sign in once with your Claude account so messages can run.</p>
      {!result?.opened && (
        <Button variant="primary" loading={open.isPending} onClick={() => open.mutate()}>
          Sign in
        </Button>
      )}
      {open.isError && <ErrorState compact error={open.error} title="The sign-in window could not be opened." />}
      {result?.opened && <p>Finish the sign-in in the window that opened, then send again.</p>}
      {result && !result.opened && (
        <div className="space-y-1.5">
          {result.reason && <p>{result.reason}</p>}
          {result.command && (
            <div className="flex flex-wrap items-center gap-2">
              <code className="min-w-0 break-all rounded border border-zinc-200 bg-white px-2 py-1 font-mono text-xs text-zinc-900 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100">
                {result.command}
              </code>
              <CopyButton text={result.command} label="Copy the command" />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
