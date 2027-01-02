import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { ChatTurnLaunchAttemptRecord } from './chat-host-ports';
import type { DaemonChatTurnAttemptKey } from './chat-turn-launch';

type State = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type Runtime = NonNullable<State['runtimeByChatId'][string]>;

interface StartingChat {
  readonly chatId: string;
  readonly messageId: string;
}

const LIVE_STATUSES: ReadonlySet<Runtime['status']> = new Set([
  'starting',
  'streaming',
  'completing',
  'awaiting_input',
]);

const isStarting = (
  runtime: Runtime | undefined,
  { messageId }: StartingChat,
): runtime is Runtime =>
  runtime?.status === 'starting' &&
  runtime.activeTurn?.userMessageId === messageId &&
  !runtime.turn?.current;

export async function showTurnStarting(
  repository: ChatStateV2Repository,
  key: DaemonChatTurnAttemptKey,
  turnRunId: string,
  now: number,
): Promise<void> {
  const { chatId, messageId } = key;
  await repository.transactWith(
    key.scope,
    (current, _revision, { turnLaunchAttempts }) => {
      const record = turnLaunchAttempts?.forMessage(chatId, messageId);
      const runtime = current.runtimeByChatId[chatId];
      if (
        record?.state !== 'claimed' ||
        record.claim?.turnRunId !== turnRunId ||
        record.stopRequestId !== undefined ||
        runtime?.turn?.current ||
        (runtime && LIVE_STATUSES.has(runtime.status))
      )
        return [];
      return [
        {
          type: 'runtime.patched',
          chatId,
          runtime: {
            ...runtime,
            queuedMessageIds: runtime?.queuedMessageIds ?? [],
            status: 'starting',
            activeTurn: { userMessageId: messageId, startedAt: now },
            lastActivityAt: now,
            error: undefined,
          },
        },
      ];
    },
    { source: 'renderer-command', chatIds: [chatId] },
  );
}

export function endingTurnStart(
  repository: ChatStateV2Repository,
  chat: StartingChat,
  ended: () => ChatTurnLaunchAttemptRecord | undefined,
): Pick<ChatStateV2Repository, 'transactWith'> {
  const { chatId } = chat;
  return {
    transactWith: (scope, decide, options) =>
      repository.transactWith(
        scope,
        async (current, revision, transaction) => {
          const starting = current.runtimeByChatId[chatId];
          if (!isStarting(starting, chat))
            return decide(current, revision, transaction);
          const { activeTurn: _started, ...rest } = starting;
          void _started;
          const before: Runtime = {
            ...rest,
            status: starting.queuedMessageIds.length > 0 ? 'queued' : 'idle',
          };
          const mutations = await decide(
            {
              ...current,
              runtimeByChatId: { ...current.runtimeByChatId, [chatId]: before },
            },
            revision,
            transaction,
          );
          const state = ended()?.state;
          return state === undefined ||
            state === 'claimed' ||
            state === 'accepted' ||
            mutations.some(
              (mutation) =>
                mutation.type === 'runtime.patched' &&
                mutation.chatId === chatId,
            )
            ? mutations
            : [
                ...mutations,
                {
                  type: 'runtime.patched',
                  chatId,
                  runtime:
                    state === 'stopped' && before.status === 'idle'
                      ? { ...before, status: 'cancelled' }
                      : before,
                },
              ];
        },
        options,
      ),
  };
}
