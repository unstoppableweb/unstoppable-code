/**
 * CAN-9909: the user's Stop and Stop all for the children the daemon's own
 * broker actors run (B4, B5a). `core.managedDelegation.stop` and `.stopAll`
 * ask this hook first, after their own scope, chat and caller checks.
 *
 * `null` means "not the daemon's": the control module then asks the connected
 * desktop owner, as it did before this hook. It is answered only when the
 * scope has no daemon actor, or its actor knows no such delegate in that
 * chat. A delegate the daemon owns always gets the broker's real result.
 *
 * It never builds an actor, and answers a retryable refusal while the scope
 * closes: that close stops the scope's children itself.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  DelegationActorHost,
  DelegationParentContext,
} from '@canopy/core-runtime/node/agent/delegation-actor/actor-host';
import type { CoreDelegationLocalRuntime } from '@canopy/core-runtime/node/agent/delegation-control';
import { stopDelegationForUser } from '@canopy/core-runtime/node/agent/delegation-actor/user-stop';
import { stopAllUnderFence } from '@canopy/core-runtime/node/agent/delegation-actor/user-stop-all';
import type { AgentDelegationError } from '@canopy/protocol/delegation';
import {
  daemonParentOwner,
  type DaemonDelegationChatTarget,
} from './daemon-parent-delegation';

export type DaemonDelegationStops = Required<
  Pick<CoreDelegationLocalRuntime, 'stop' | 'stopAll'>
>;

/** A depth-0 user context for the chat's tree, as desktop's Stop builds it. */
function userStopParent(
  target: DaemonDelegationChatTarget,
): DelegationParentContext {
  return {
    ...daemonParentOwner(target),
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

/** Daemon children register no watches and send no completion notices yet. */
const nothing = (): Promise<void> => Promise.resolve();

export function createDaemonDelegationStops(
  brokers: Pick<DelegationActorHost, 'existingActor'>,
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
      const parent = userStopParent({ projectId, worktreeId, chatId });
      // The broker's own access rule: only this chat's delegates.
      if (!broker.inspect(parent, delegationId)) return null;
      const result = await stopDelegationForUser({
        broker,
        parent,
        delegationId,
        ...(expectedRunGeneration !== undefined && { expectedRunGeneration }),
        retireWatchers: nothing,
      });
      return result.ok ? { ok: true } : failed(result.error);
    },
    stopAll: async ({ projectId, worktreeId, chatId }) => {
      const actor = await brokers.existingActor({ projectId, worktreeId });
      if (!actor) return null;
      if (actor === 'closing') return closing();
      const { broker } = actor;
      const parent = userStopParent({ projectId, worktreeId, chatId });
      if (
        broker.list(parent).length +
          broker.activeCount(parent) +
          broker.queuedCount(parent) ===
        0
      )
        return null;
      // The daemon has no per-chat spawn fence. The rounds need none to be
      // truthful: they list again after every stop, and succeed only once
      // nothing in the chat is live, queued or still being admitted.
      const result = await stopAllUnderFence({
        broker,
        parent,
        chat: {
          holdStopAllFence: () => (): void => undefined,
          fenceNotices: nothing,
          nextActivity: (ms) => delay(ms),
          retireWatchers: nothing,
        },
      });
      return result.ok ? { ok: true, ...result.value } : failed(result.error);
    },
  };
}
