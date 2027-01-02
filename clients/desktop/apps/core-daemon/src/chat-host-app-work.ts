import { randomUUID } from 'node:crypto';
import { WORKER_PIPELINE_OWNER_SERVED_REVISIONS } from '@canopy/protocol/canopy-core';
import {
  CHAT_CLOSE_OWNER_SCOPE,
  type ChatCloseOwner,
} from './chat-host-close-hooks';

const ACTION = 'owner.chat.backgroundWork.read';
const READ_LIMIT_MS = 5_000;
const RECONNECT_MS = 30_000;

export type DaemonChatAppWork =
  | 'running'
  | 'idle'
  | 'unanswered'
  | 'cannot_ask'
  | 'app_gone';

export type ReadDaemonChatAppWork = (chat: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}) => Promise<DaemonChatAppWork>;

async function askApp(
  owner: ChatCloseOwner,
  { projectId, worktreeId, chatId }: Parameters<ReadDaemonChatAppWork>[0],
  limitMs: number,
): Promise<'running' | 'idle' | 'unanswered'> {
  try {
    const { result } = await owner.broker.raiseOwner(
      {
        requestId: randomUUID(),
        executionId: CHAT_CLOSE_OWNER_SCOPE,
        jobId: '_run',
        stepId: '_run',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: new Date(Date.now() + limitMs).toISOString(),
        request: { action: ACTION, projectId, worktreeId, chatId },
      },
      AbortSignal.timeout(limitMs),
    );
    if (
      result.status !== 'owner' ||
      result.value.kind !== 'chat.backgroundWork.read'
    )
      return 'unanswered';
    return result.value.running ? 'running' : 'idle';
  } catch {
    return 'unanswered';
  }
}

export function createDaemonChatAppWork(options: {
  readonly owner: ChatCloseOwner | undefined;
  readonly connected?: () => boolean;
  readonly now?: () => number;
  readonly readLimitMs?: number;
}): { readonly read: ReadDaemonChatAppWork; close(): void } {
  const { owner } = options;
  const now = options.now ?? Date.now;
  let lastSeen = now();
  const off = owner?.onOwnerChange(() => {
    lastSeen = now();
  });
  return {
    read: async ({ projectId, worktreeId, chatId }) => {
      const subscribed = owner?.ownerSubscribed() === true;
      if (
        owner &&
        subscribed &&
        owner.broker.servesOwner(
          ACTION,
          WORKER_PIPELINE_OWNER_SERVED_REVISIONS[ACTION],
        )
      )
        return askApp(
          owner,
          { projectId, worktreeId, chatId },
          options.readLimitMs ?? READ_LIMIT_MS,
        );
      return subscribed ||
        options.connected?.() ||
        now() - lastSeen < RECONNECT_MS
        ? 'cannot_ask'
        : 'app_gone';
    },
    close: () => off?.(),
  };
}
