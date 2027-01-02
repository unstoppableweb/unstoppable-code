import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  DelegationActorHost,
  DelegationParentContext,
} from '@canopy/core-runtime/node/agent/delegation-actor/actor-host';
import type { CoreDelegationLocalRuntime } from '@canopy/core-runtime/node/agent/delegation-control';
import { stopDelegationForUser } from '@canopy/core-runtime/node/agent/delegation-actor/user-stop';
import { stopAllUnderFence } from '@canopy/core-runtime/node/agent/delegation-actor/user-stop-all';
import type {
  AgentDelegationError,
  AgentDelegationSnapshot,
  AgentDelegationResult,
} from '@canopy/protocol/delegation';
import type { DaemonChildHarness } from './delegated-child-policy';
import {
  daemonParentOwner,
  type DaemonDelegationChatTarget,
} from './daemon-parent-delegation';

export type DaemonDelegationStops = Required<
  Pick<CoreDelegationLocalRuntime, 'stop' | 'stopAll'>
>;

function userStopParent(
  target: DaemonDelegationChatTarget,
  harness: DaemonChildHarness,
): DelegationParentContext {
  return {
    ...daemonParentOwner(target, harness),
    turnId: 'user-stop',
    toolCallId: `user-stop:${randomUUID()}`,
    controlAuthor: 'user',
  };
}

const failed = ({
  message,
  code,
  retryable,
}: AgentDelegationError): {
  readonly ok: false;
  readonly error: string;
  readonly errorCode: AgentDelegationError['code'];
  readonly retryable: boolean;
} => ({ ok: false, error: message, errorCode: code, retryable });

const closing = (): ReturnType<typeof failed> =>
  failed({
    code: 'parent_unavailable',
    message: 'This chat’s delegates are already being closed.',
    retryable: true,
  });

const PARENT_HARNESSES: readonly DaemonChildHarness[] = ['codex', 'claude'];

const nothing = (): Promise<void> => Promise.resolve();

export function createDaemonDelegationStops(
  brokers: Pick<DelegationActorHost, 'existingActor'>,
  purpose: 'user' | 'chat-close' = 'user',
): DaemonDelegationStops {
  return {
    stop: async ({
      projectId,
      worktreeId,
      chatId,
      delegationId,
      expectedRunGeneration,
    }) => {
      const actor = await brokers.existingActor({ projectId, worktreeId });
      if (!actor) return null;
      if (actor === 'closing') return closing();
      const { broker } = actor;
      const parent = PARENT_HARNESSES.map((harness) =>
        userStopParent({ projectId, worktreeId, chatId }, harness),
      ).find((owner) => broker.inspect(owner, delegationId));
      if (!parent) return null;
      const result = await stopDelegationForUser({
        broker,
        parent,
        delegationId,
        ...(expectedRunGeneration !== undefined && { expectedRunGeneration }),
        retireWatchers: nothing,
      });
      return result.ok ? { ok: true } : failed(result.error);
    },
    stopAll: async ({ projectId, worktreeId, chatId }, signal) => {
      const closingChat = purpose === 'chat-close';
      if (closingChat) signal.throwIfAborted();
      const actor = await brokers.existingActor({ projectId, worktreeId });
      if (closingChat) signal.throwIfAborted();
      if (!actor) return null;
      if (actor === 'closing') return closing();
      const { broker } = actor;
      const parents = PARENT_HARNESSES.map((harness) =>
        userStopParent({ projectId, worktreeId, chatId }, harness),
      ).filter(
        (parent) =>
          broker.list(parent).length +
            broker.activeCount(parent) +
            broker.queuedCount(parent) >
          0,
      );
      if (parents.length === 0) return null;
      const stopped: string[] = [];
      for (const parent of parents) {
        if (closingChat) signal.throwIfAborted();
        broker.withdrawMessages(parent);
        const result = await stopAllUnderFence({
          broker,
          parent,
          ...(closingChat && {
            signal,
            stopRoot: (
              snapshot: AgentDelegationSnapshot,
            ): Promise<AgentDelegationResult<unknown>> => {
              signal.throwIfAborted();
              if (snapshot.runGeneration === undefined)
                throw new Error('delegate_generation_unavailable');
              return broker.stop(
                parent,
                snapshot.delegationId,
                'user_cancelled',
                {
                  expectedRunGeneration: snapshot.runGeneration,
                },
              );
            },
          }),
          chat: {
            holdStopAllFence: () => (): void => undefined,
            fenceNotices: nothing,
            nextActivity: (ms) => delay(ms),
            retireWatchers: nothing,
          },
        });
        if (!result.ok) return failed(result.error);
        stopped.push(...result.value.delegationIds);
      }
      return {
        ok: true,
        stopped: stopped.length,
        delegationIds: stopped.sort(),
      };
    },
  };
}
