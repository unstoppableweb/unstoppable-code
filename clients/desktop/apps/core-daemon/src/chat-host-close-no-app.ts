import { randomUUID } from 'node:crypto';
import type { DelegationActorHost } from '@canopy/core-runtime/node/agent/delegation-actor/actor-host';
import type { ClaudeWorkerRunner } from '@canopy/core-runtime/node/agent/claude-worker-runner';
import type { ChatArchiveTarget } from '@canopy/core-runtime/node/chat/archive-effects';
import { notifyLedgerSessionEnded } from '@canopy/core-runtime/node/ledger/session-end-sweep-ports';
import type { DaemonChatCloseBlockReason } from './chat-host-archive';
import { createDaemonDelegationStops } from './daemon-delegation-stop';
import { daemonParentOwner } from './daemon-parent-delegation';

type ScopeKey = Pick<ChatArchiveTarget, 'projectId' | 'worktreeId'>;

export interface DaemonChatCloseLocalSteps {
  readonly blockReasons: (
    scope: ScopeKey,
    chatIds: readonly string[],
  ) => Promise<Map<string, DaemonChatCloseBlockReason>>;
  readonly turnHeld: (target: ChatArchiveTarget) => boolean;
  readonly hasLiveWorker: (target: ChatArchiveTarget) => boolean;
  readonly stopWorkers: (target: ChatArchiveTarget) => Promise<void>;
  readonly stopDelegates: (
    target: ChatArchiveTarget,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly recordArchived: (
    target: ChatArchiveTarget,
    archivedAt: string,
  ) => Promise<boolean>;
}

export interface DaemonChatCloseLocalOptions {
  readonly brokers: Pick<DelegationActorHost, 'existingActor' | 'holdScope'>;
  readonly claudeWorkers: () =>
    | Pick<ClaudeWorkerRunner, 'hasLiveWorker' | 'cancelChatWorkers'>
    | undefined;
  readonly foregroundTurn: (key: {
    readonly scope: ScopeKey;
    readonly chatId: string;
  }) => { readonly turnId: string } | undefined;
}

export function createDaemonChatCloseLocalSteps(
  options: DaemonChatCloseLocalOptions,
): DaemonChatCloseLocalSteps {
  const { brokers } = options;
  const stops = createDaemonDelegationStops(brokers, 'chat-close');
  const turnHeld = ({
    projectId,
    worktreeId,
    chatId,
  }: ChatArchiveTarget): boolean =>
    options.foregroundTurn({ scope: { projectId, worktreeId }, chatId }) !==
    undefined;
  const hasLiveWorker = ({
    projectId,
    worktreeId,
    chatId,
  }: ChatArchiveTarget): boolean =>
    options.claudeWorkers()?.hasLiveWorker({ projectId, worktreeId, chatId }) ??
    false;
  const stopWorkers = async ({
    projectId,
    worktreeId,
    chatId,
  }: ChatArchiveTarget): Promise<void> =>
    options
      .claudeWorkers()
      ?.cancelChatWorkers({ projectId, worktreeId, chatId });

  return {
    turnHeld,
    hasLiveWorker,
    stopWorkers,
    blockReasons: async ({ projectId, worktreeId }, chatIds) => {
      (await brokers.holdScope({ projectId, worktreeId }, true))();
      const blocked = new Map<string, DaemonChatCloseBlockReason>();
      const actor = await brokers.existingActor({ projectId, worktreeId });
      for (const chatId of chatIds) {
        const target = { projectId, worktreeId, chatId };
        let delegates = actor === 'closing';
        if (actor && actor !== 'closing') {
          const parent = {
            ...daemonParentOwner(target),
            turnId: 'chat-close',
            toolCallId: `chat-close:${randomUUID()}`,
          };
          delegates =
            actor.broker.activeCount(parent) +
              actor.broker.queuedCount(parent) >
            0;
        }
        if (delegates || hasLiveWorker(target))
          blocked.set(chatId, 'delegates');
        else if (turnHeld(target)) blocked.set(chatId, 'turn');
      }
      return blocked;
    },
    stopDelegates: async ({ projectId, worktreeId, chatId }, signal) => {
      const stopped = await stops.stopAll(
        { projectId, worktreeId, chatId },
        signal,
      );
      if (stopped && !stopped.ok) throw new Error('delegates_still_running');
    },
    recordArchived: async ({ projectId, worktreeId, chatId }, archivedAt) => {
      const outcome = await notifyLedgerSessionEnded({
        target: { projectId, worktreeId },
        actor: { kind: 'chat', originKey: chatId },
        recipient: { kind: 'user' },
        reason: 'chat_archived',
        transitionKey: `chat-archive:${projectId}:${worktreeId}:${chatId}:${archivedAt}`,
        transitionAt: archivedAt,
      });
      return outcome !== 'failed';
    },
  };
}
