import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { MAIN_HOSTED_STOP_DEADLINE } from '../lib/main-hosted-stop-deadline';
import { logMainProcessWarn } from '../lib/main-process-logging';

interface Chat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

interface StoppingAgent {
  readonly chat: string;
  over: Promise<void>;
  unconfirmed: boolean;
}

const stopping = new Set<StoppingAgent>();

const keyOf = ({ projectId, worktreeId, chatId }: Chat): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

const stoppingIn = (chat: Chat): StoppingAgent[] => {
  const key = keyOf(chat);
  return Array.from(stopping).filter((agent) => agent.chat === key);
};

export function noteStoppingAgent(
  chat: Chat,
  stopped: Promise<void>,
  lateEnd: () => Promise<unknown> | undefined,
): void {
  const agent: StoppingAgent = {
    chat: keyOf(chat),
    over: Promise.resolve(),
    unconfirmed: false,
  };
  const gone = (): void => {
    stopping.delete(agent);
  };
  agent.over = stopped.then(gone, (error: unknown) => {
    agent.unconfirmed = true;
    logMainProcessWarn(
      `[chat] The agent of an ended turn in ${chat.chatId} could not be confirmed stopped`,
      error,
    );
    void lateEnd()?.then(gone, () => undefined);
  });
  stopping.add(agent);
}

export const isAgentStopping = (chat: Chat): boolean =>
  stoppingIn(chat).length > 0;

export async function agentsStopped(
  chat: Chat,
  given?: AbortSignal,
): Promise<boolean> {
  const limit = new AbortController();
  const timer = setTimeout(
    () => limit.abort(),
    3 * MAIN_HOSTED_STOP_DEADLINE.ms,
  );
  const end = given ? AbortSignal.any([limit.signal, given]) : limit.signal;
  const ended = new Promise<void>((resolve) => {
    end.addEventListener('abort', () => resolve(), { once: true });
  });
  try {
    for (
      let agents = stoppingIn(chat);
      agents.length > 0;
      agents = stoppingIn(chat)
    ) {
      if (end.aborted || agents.some(({ unconfirmed }) => unconfirmed))
        return false;
      await Promise.race([ended, Promise.all(agents.map(({ over }) => over))]);
    }
    return true;
  } finally {
    clearTimeout(timer);
  }
}

export const AGENT_STILL_STOPPING =
  "Couldn't start a turn because the last one in this chat is still stopping. Try again in a moment, or restart the app if this keeps happening.";
export const AGENT_STOPPING_REASON = 'agent_stopping';

export async function assertAgentsStopped(chat: Chat): Promise<void> {
  if (!isAgentStopping(chat) || (await agentsStopped(chat))) return;
  throw new CanopyOperationError({
    kind: 'failed_precondition',
    message: AGENT_STILL_STOPPING,
    details: { reason: AGENT_STOPPING_REASON },
    retry: { kind: 'never' },
  });
}
