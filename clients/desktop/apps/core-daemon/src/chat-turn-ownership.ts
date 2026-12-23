import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { ChatQueueOwnershipPort } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import {
  createChatTurnOwnershipSource,
  type ChatTurnStateSource,
} from '@canopy/core-runtime/node/chat/queue/chat-turn-ownership';
import { evaluateTurnAdmission } from '@canopy/core-runtime/node/chat/queue/chat-turn-phase';
import type {
  ChatTurnStateChange,
  ChatTurnStateScope,
} from '@canopy/core-runtime/node/chat/queue/chat-turn-state-handoff';
import {
  daemonChatQueueHandBack,
  daemonChatQueueWakeBlocker,
} from './chat-host-queue';
import type { DaemonChatTurnAttemptsOptions } from './chat-turn-launch';

type TurnState = NonNullable<ReturnType<ChatTurnStateSource['getTurnState']>>;

/** A chat with no persisted turn state: idle, nothing running. */
const IDLE: TurnState = {
  phase: 'idle',
  decisionPending: false,
  catchingUp: false,
  endedTurnIds: [],
  background: { native: [], managed: { live: 0, queued: 0 } },
};

/**
 * CAN-9909 D3 wiring: the daemon chat host's canonical turn ownership, which
 * its queue admits by and a launch's park reads. Main's source is its chat
 * state service; the daemon runs no turn reducer, so its receipts are the
 * turns it accepted itself (AQ-5b2) and its committed half is the
 * repository's persisted turn state.
 */
export interface DaemonChatTurnOwnership {
  readonly port: ChatQueueOwnershipPort;
  /** Publishes the scope's live turn state (a daemon-accepted run's). */
  publish(scope: ChatTurnStateScope, state: TurnState): void;
  /** Hydrates the scope; true once its ownership is known. Never throws. */
  known(scope: ChatTurnStateScope): Promise<boolean>;
  /** The scopes where a published live turn of this user message runs now. */
  runningScopes(
    chatId: string,
    userMessageId: string,
  ): { readonly projectId: string; readonly worktreeId: string }[];
  dispose(): void;
}

const keyOf = ({ projectId, worktreeId, chatId }: ChatTurnStateScope): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

export function createDaemonChatTurnOwnership(options: {
  readonly getRepository: () => ChatStateV2Repository | undefined;
}): DaemonChatTurnOwnership {
  const aggregate = createChatTurnOwnershipSource();
  const live = new Map<
    string,
    { scope: ChatTurnStateScope; state: TurnState; generation: number }
  >();
  const listeners = new Set<(change: ChatTurnStateChange) => void>();
  const source: ChatTurnStateSource = {
    getTurnState: (scope) => live.get(keyOf(scope))?.state,
    onTurnStateChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    // No daemon turn reducer commits yet; the committed half is hydrated.
    onTurnStateCommitted: () => () => undefined,
  };
  // As main's `loadCommittedTurnState`: a failed or unrecoverable read
  // rejects, so it can never certify a chat idle.
  const unbind = aggregate.bind(source, async (scope) => {
    const repository = options.getRepository();
    if (!repository) throw new Error('The chat host has not started.');
    const target = { projectId: scope.projectId, worktreeId: scope.worktreeId };
    const state = await repository.getState(target, { chatIds: [] });
    const broken = repository
      .getDiagnostics(target)
      .find(
        ({ kind }) =>
          kind === 'unrecoverable_snapshot' || kind === 'unrecoverable_journal',
      );
    if (broken) throw new Error(broken.message);
    return state.runtimeByChatId[scope.chatId]?.turn ?? IDLE;
  });
  return {
    port: aggregate,
    publish: (scope, state): void => {
      const key = keyOf(scope);
      const generation = (live.get(key)?.generation ?? 0) + 1;
      live.set(key, { scope, state, generation });
      for (const listener of listeners)
        listener({ scope, state, effects: [], generation, cause: 'lifecycle' });
    },
    known: async (scope): Promise<boolean> => {
      try {
        await aggregate.hydrate(scope);
      } catch {
        return false;
      }
      return aggregate.getSnapshot(scope).knowledge === 'known';
    },
    runningScopes: (chatId, userMessageId) =>
      [...live.values()]
        .filter(
          ({ scope, state }) =>
            scope.chatId === chatId &&
            state.current?.userMessageId === userMessageId,
        )
        .map(({ scope: { projectId, worktreeId } }) => ({
          projectId,
          worktreeId,
        })),
    dispose: (): void => {
      unbind();
      aggregate.dispose();
      listeners.clear();
      live.clear();
    },
  };
}

/**
 * D3: what the composed turn attempts park by. A launch hydrates its scope's
 * ownership first; unknown ownership never proceeds (fail closed).
 */
export function daemonChatTurnParking(
  ownership: DaemonChatTurnOwnership,
): Pick<
  DaemonChatTurnAttemptsOptions,
  'wakeBlocker' | 'handBack' | 'ownershipKnown' | 'ownershipAllowsAdmissionNow'
> {
  return {
    wakeBlocker: daemonChatQueueWakeBlocker(ownership.port),
    handBack: daemonChatQueueHandBack(),
    ownershipAllowsAdmissionNow: ({ scope, chatId }) =>
      ownership.port.isBound() &&
      evaluateTurnAdmission(ownership.port.getSnapshot({ ...scope, chatId }))
        .kind === 'allow',
    ownershipKnown: ({ scope, chatId }) =>
      ownership.known({ ...scope, chatId }),
  };
}
