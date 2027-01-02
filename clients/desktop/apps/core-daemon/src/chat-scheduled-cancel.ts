import {
  ChatTurnLaunchAttemptsView,
  type ChatTurnLaunchAttemptRecord,
} from './chat-host-ports';
import { findWaitingChats, type WaitingChat } from './chat-host-start-waiting';
import {
  savedSend,
  serviceSent,
  type QueuedRow,
  type ScheduledRowRepository as Repository,
} from './chat-scheduled-holds';
import type { ScheduledChatSend } from './chat-scheduled-send';
import {
  SCHEDULE_ENDS,
  type RunCanceledReader,
} from './chat-scheduled-standing';

type Scope = Pick<WaitingChat, 'projectId' | 'worktreeId'>;
const TRIES = 3;
const AGAIN_MS = 1_000;
const AGAIN_MAX_MS = 60_000;

type Cleanup = 'ended' | 'nothing' | 'waits';

export interface ScheduledCancelOptions {
  readonly dataRoot: string;
  readonly getRepository: () => Repository | undefined;
  readonly admit: <T>(scope: Scope, run: () => Promise<T>) => Promise<T>;
  readonly end: (
    scope: Scope,
    record: ChatTurnLaunchAttemptRecord,
    rowId: string,
    reason: string,
  ) => Promise<boolean>;
  readonly leaveQueue: (target: WaitingChat, rowId: string) => void;
  readonly isCanceled?: RunCanceledReader;
  readonly onError: (error: unknown, context: string) => void;
  readonly find?: typeof findWaitingChats;
}

export interface ScheduledCancel {
  readonly endWaiting: ScheduledChatSend['endWaiting'];
  readonly endCanceled: (
    target: WaitingChat,
    rows: readonly QueuedRow[],
  ) => Promise<Cleanup>;
  dispose(): void;
}

export function createScheduledCancel(
  options: ScheduledCancelOptions,
): ScheduledCancel {
  const find = options.find ?? findWaitingChats;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let closed = false;
  const report = (error: unknown): void =>
    options.onError(error, 'chat-host:scheduled-cancel');

  const endIn = async (
    target: WaitingChat,
    runId: string,
  ): Promise<Cleanup> => {
    const { projectId, worktreeId, chatId } = target;
    const scope = { projectId, worktreeId };
    for (let tries = 0; tries < TRIES; tries += 1) {
      const repository = options.getRepository();
      if (!repository) return 'waits';
      const { runtimeByChatId } = await repository.getState(
        scope,
        { chatIds: [chatId] },
        { initializeIfMissing: false },
      );
      const view = new ChatTurnLaunchAttemptsView(
        await repository.getTurnLaunchAttempts(scope),
        0,
      );
      const rows = runtimeByChatId[chatId]?.queuedMessages ?? [];
      const found = rows
        .map((row) => ({ row, record: savedSend(target, row, view) }))
        .find(({ record }) => record?.scheduledRun?.runId === runId);
      if (!found?.record) return 'nothing';
      const { row, record } = found;
      if (await options.end(scope, record, row.id, SCHEDULE_ENDS.canceled)) {
        options.leaveQueue(target, row.id);
        return 'ended';
      }
    }
    return 'waits';
  };

  const endCanceledIn = async (
    target: WaitingChat,
    rows: readonly QueuedRow[],
    isCanceled: RunCanceledReader,
  ): Promise<Cleanup> => {
    const { projectId, worktreeId } = target;
    const scope = { projectId, worktreeId };
    const repository = options.getRepository();
    if (closed || !repository) return 'waits';
    const view = new ChatTurnLaunchAttemptsView(
      await repository.getTurnLaunchAttempts(scope),
      0,
    );
    let left: Cleanup = 'nothing';
    for (const row of rows) {
      const record = savedSend(target, row, view);
      if (!record?.scheduledRun) continue;
      const canceled = await isCanceled(record.scheduledRun.runId).catch(
        (error: unknown) => {
          report(error);
          return 'unread' as const;
        },
      );
      if (canceled === 'unread') left = 'waits';
      if (canceled !== true) continue;
      if (await options.end(scope, record, row.id, SCHEDULE_ENDS.canceled)) {
        options.leaveQueue(target, row.id);
        return 'ended';
      }
      left = 'waits';
    }
    return left;
  };

  const endInChat = (target: WaitingChat, runId: string): Promise<Cleanup> =>
    options.admit(target, () => endIn(target, runId));

  const chatsIn = (scope: Scope): Promise<WaitingChat[]> =>
    options.admit(scope, async () => {
      const state = await options
        .getRepository()
        ?.getState(scope, {}, { initializeIfMissing: false });
      return Object.entries(state?.runtimeByChatId ?? {})
        .filter(([, { queuedMessages }]) => (queuedMessages?.length ?? 0) > 0)
        .map(([chatId]) => ({ ...scope, chatId }));
    });

  const endAnywhere = async (runId: string): Promise<Cleanup> => {
    let waits = false;
    const missed = (error: unknown): void => {
      waits = true;
      report(error);
    };
    for await (const found of find(options.dataRoot, missed))
      try {
        const { projectId, worktreeId } = found;
        const chats =
          'chatId' in found
            ? [found]
            : await chatsIn({ projectId, worktreeId });
        for (const chat of chats) {
          const left = await endInChat(chat, runId);
          if (left === 'ended') return left;
          waits ||= left === 'waits';
        }
      } catch (error) {
        missed(error);
      }
    return waits ? 'waits' : 'nothing';
  };

  const cleanUp = async (
    runId: string,
    target: WaitingChat | undefined,
    againMs: number,
  ): Promise<void> => {
    if (closed) return;
    const left = await (
      target ? endInChat(target, runId) : endAnywhere(runId)
    ).catch((error: unknown): Cleanup => {
      report(error);
      return 'waits';
    });
    if (left !== 'waits' || closed) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      void cleanUp(runId, target, Math.min(againMs * 2, AGAIN_MAX_MS));
    }, againMs);
    timer.unref?.();
    timers.add(timer);
  };

  return {
    endWaiting: (runId, target) => cleanUp(runId, target, AGAIN_MS),
    endCanceled: async (target, rows) => {
      const { isCanceled } = options;
      if (!isCanceled || !rows.some((row) => serviceSent(target, row)))
        return 'nothing';
      return endCanceledIn(target, rows, isCanceled).catch(
        (error: unknown): Cleanup => {
          report(error);
          return 'waits';
        },
      );
    },
    dispose: () => {
      closed = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}
