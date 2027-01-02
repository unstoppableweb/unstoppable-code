import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import type { ChatQueueService } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  type ChatTurnLaunchAttemptRecord,
  ChatTurnLaunchAttemptsView,
} from './chat-host-ports';
import { underOwnWorktreeId } from './chat-host-queue';
import type { DaemonChatSessionTarget } from './chat-host-sessions';
import {
  cameBackToQueue,
  latestUserMessageId,
  returnedAttempt,
  type DaemonChatTurnAttempts,
} from './chat-turn-launch';

export interface DaemonChatRunningTurn {
  readonly messageId: string;
  readonly stop: (context: CanopyHandlerContext) => Promise<boolean>;
  readonly release: () => void;
}

export type DaemonChatRunningTurnReader = (
  target: DaemonChatSessionTarget,
  expectedUserMessageId: string | undefined,
) => Promise<DaemonChatRunningTurn | undefined>;

const findLastRecord = (
  records: readonly ChatTurnLaunchAttemptRecord[],
  matches: (record: ChatTurnLaunchAttemptRecord) => boolean,
): ChatTurnLaunchAttemptRecord | undefined =>
  [...records].reverse().find(matches);

const byGeneration = (
  a: ChatTurnLaunchAttemptRecord,
  b: ChatTurnLaunchAttemptRecord,
): number => a.admissionGeneration - b.admissionGeneration;

export function isProviderStopRefusal(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const details: unknown = error.payload.details;
  return (
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'requires') === 'provider_stop'
  );
}

export function createDaemonChatRunningTurnReader(options: {
  readonly attempts: Pick<
    DaemonChatTurnAttempts,
    | 'awaitsCheckout'
    | 'holds'
    | 'holdsUnconfirmed'
    | 'holdChildren'
    | 'launching'
    | 'stop'
    | 'turnRuns'
  >;
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly getQueue?: () => Pick<ChatQueueService, 'isNextToStart'> | undefined;
}): DaemonChatRunningTurnReader {
  const { attempts } = options;
  return async (target, expectedUserMessageId) => {
    const repository = options.getRepository();
    if (!repository) throw new Error('The chat host has not started.');
    const { projectId, worktreeId, chatId } = target;
    const scope = { projectId, worktreeId };
    const read = async (): Promise<ChatTurnLaunchAttemptRecord[]> =>
      new ChatTurnLaunchAttemptsView(
        await repository.getTurnLaunchAttempts(scope),
        0,
      )
        .toLedger()
        .records.filter(
          (record) =>
            record.chatId === chatId &&
            (expectedUserMessageId === undefined ||
              record.messageId === expectedUserMessageId),
        )
        .sort(byGeneration);
    const launching = ({
      state,
      attemptRef,
    }: ChatTurnLaunchAttemptRecord): boolean =>
      state === 'claimed' && attempts.launching(attemptRef);
    const unknownOutcome = async (
      records: readonly ChatTurnLaunchAttemptRecord[],
    ): Promise<ChatTurnLaunchAttemptRecord | undefined> => {
      const unsettled = records.filter(({ state }) => state === 'claimed');
      if (unsettled.length === 0) return undefined;
      const state = await repository.getState(scope, { chatIds: [chatId] });
      const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
      if (!tab || tab.kind === 'file') return undefined;
      const latest = latestUserMessageId(tab.messages);
      const ended = state.runtimeByChatId[chatId]?.turn?.endedTurnIds ?? [];
      return findLastRecord(
        unsettled,
        ({ messageId, claim }) =>
          messageId === latest && !(claim && ended.includes(claim.turnRunId)),
      );
    };

    const queueTarget = underOwnWorktreeId(target);
    const nothingRuns = ({
      messageId,
      eventNamespace,
      admissionGeneration,
    }: ChatTurnLaunchAttemptRecord): boolean =>
      attempts.turnRuns?.({
        scope,
        chatId,
        messageId,
        eventNamespace,
        admissionGeneration,
      }) === false;
    const startsNext = (record: ChatTurnLaunchAttemptRecord): boolean =>
      nothingRuns(record) &&
      options.getQueue?.()?.isNextToStart(queueTarget, record.messageId) ===
        true;

    let records = await read();
    if (
      records.some((record) => record.state === 'claimed' && !launching(record))
    )
      records = await read();
    const hookMessageId = chatId.startsWith('chat-hook-')
      ? 'msg-' + chatId.slice('chat-'.length)
      : undefined;
    const hook =
      hookMessageId !== undefined && expectedUserMessageId === hookMessageId;
    const waitingForSetup = async (): Promise<
      ChatTurnLaunchAttemptRecord | undefined
    > => {
      const { runtimeByChatId } = await repository.getState(scope, {
        chatIds: [],
      });
      const [first] = runtimeByChatId[chatId]?.queuedMessages ?? [];
      const next = findLastRecord(
        records,
        (record) =>
          record.state === 'admitted' &&
          first !== undefined &&
          record.queueEntryId === first.id &&
          nothingRuns(record),
      );
      return next && (await attempts.awaitsCheckout?.(scope, next))
        ? next
        : undefined;
    };
    const running =
      findLastRecord(
        records,
        ({ state, claim }) =>
          state === 'accepted' &&
          claim !== undefined &&
          attempts.holds(claim.turnRunId) !== false,
      ) ??
      findLastRecord(
        records,
        ({ state, claim }) =>
          state === 'claimed' &&
          claim !== undefined &&
          attempts.holdsUnconfirmed?.(claim.turnRunId) === true,
      ) ??
      findLastRecord(
        records,
        ({ state, outcome, claim, stopRequestId }) =>
          state === 'ended' &&
          outcome === 'cancelled' &&
          stopRequestId !== undefined &&
          claim !== undefined &&
          claim.host === undefined &&
          (attempts.holds(claim.turnRunId) === true ||
            attempts.holdsUnconfirmed?.(claim.turnRunId) === true),
      ) ??
      records.find(launching) ??
      (await unknownOutcome(records)) ??
      (expectedUserMessageId === undefined
        ? undefined
        : findLastRecord(
            records,
            ({ state, claim, queueEntryId, stopRequestId, attemptRef }) =>
              queueEntryId === undefined &&
              ((state === 'admitted' && claim === undefined) ||
                (hook &&
                  (state === 'stopped' || state === 'ended') &&
                  stopRequestId === `chat-stop:person:${attemptRef}`)),
          )) ??
      findLastRecord(
        records,
        (record) =>
          (expectedUserMessageId === undefined
            ? record.state === 'admitted' && startsNext(record)
            : record.state === 'admitted' || record.state === 'parked') &&
          cameBackToQueue(records, record),
      ) ??
      (await waitingForSetup());
    if (!running) return undefined;
    const { attemptRef } = running;
    const release =
      running.claim && attempts.holdChildren?.(running.claim.turnRunId);
    const stopAs = async (
      { messageId, eventNamespace, admissionGeneration, claim }: typeof running,
      context: CanopyHandlerContext,
    ): Promise<boolean> => {
      try {
        const outcome = await attempts.stop(
          {
            scope: { workspaceId: projectId, worktreeId },
            messageId,
            eventNamespace,
            attemptRef,
            admissionGeneration,
            turnRunId: claim?.turnRunId ?? attemptRef,
            stopRequestId:
              messageId === hookMessageId
                ? `chat-stop:person:${attemptRef}`
                : `chat-stop:${attemptRef}`,
          },
          context,
        );
        return outcome === 'stopped';
      } catch (error) {
        if (!isProviderStopRefusal(error)) throw error;
        const left = await read();
        const named = left.find((record) => record.attemptRef === attemptRef);
        const run = (named && returnedAttempt(left, named))?.claim ?? claim;
        if (run && attempts.holds(run.turnRunId) === false) return false;
        throw error;
      }
    };
    return {
      messageId: running.messageId,
      release: () => release?.(),
      stop: async (context) => {
        if (await stopAs(running, context)) return true;
        if (running.claim) return false;
        const claimed = (await read()).find(
          (record) => record.attemptRef === attemptRef,
        );
        return claimed?.claim ? stopAs(claimed, context) : false;
      },
    };
  };
}
