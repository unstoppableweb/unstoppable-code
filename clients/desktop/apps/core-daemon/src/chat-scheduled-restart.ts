import { classifyChatScopeProject } from '@canopy/protocol/chat-targets';
import {
  ChatTurnLaunchAttemptsView,
  type ChatTurnLaunchAttemptRecord,
} from './chat-host-ports';
import {
  findWaitingChats,
  rowsInOrder,
  type DaemonDesktopOwnerPresence,
  type WaitingChat,
} from './chat-host-start-waiting';
import {
  chatStopped,
  isServiceSentMessageId,
  senderRowHeld,
} from './chat-queued-row-sender';
import {
  savedSend,
  servesAlone,
  serviceSent,
  startVerdict,
  type ScheduledRowRepository as Repository,
} from './chat-scheduled-holds';
import type { ScheduledStandingReader } from './chat-scheduled-standing';

type Scope = Pick<WaitingChat, 'projectId' | 'worktreeId'>;
const LOOK_MS = 1_000;
const AGAIN_MAX_MS = 5 * 60_000;

export const OTHERS_WAIT =
  "This scheduled message wasn't sent. The background service restarted while it waited, and starting it would also start other messages that wait in this chat.";

export interface ScheduledRestartOptions {
  readonly dataRoot: string;
  readonly startedAt: number;
  readonly owner: DaemonDesktopOwnerPresence;
  readonly getRepository: () => Repository | undefined;
  readonly admit: <T>(scope: Scope, run: () => Promise<T>) => Promise<T>;
  readonly recover: (scope: Scope, chatId: string) => Promise<void>;
  readonly ownerNow: (
    projectId: string,
  ) => Promise<ChatTurnLaunchAttemptRecord['sentOwner']>;
  readonly standing: ScheduledStandingReader;
  readonly end: (
    scope: Scope,
    record: ChatTurnLaunchAttemptRecord,
    rowId: string,
    reason: string,
  ) => Promise<boolean>;
  readonly wake: (target: WaitingChat) => void | Promise<void>;
  readonly onError: (error: unknown, context: string) => void;
  readonly now: () => number;
  readonly find?: typeof findWaitingChats;
  readonly held?: typeof senderRowHeld;
}

export interface ScheduledRestart {
  dispose(): void;
}

const takenBeforeCrash = (record: ChatTurnLaunchAttemptRecord): boolean =>
  record.state === 'claimed' &&
  record.queueEntryId !== undefined &&
  record.automationRun === true &&
  isServiceSentMessageId(record.messageId);

export function createScheduledRestart(
  options: ScheduledRestartOptions,
): ScheduledRestart {
  const find = options.find ?? findWaitingChats;
  const isHeld = options.held ?? senderRowHeld;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let againMs = LOOK_MS;

  const told = new Set<string>();
  const report = (error: unknown): void => {
    const words = String(error);
    if (told.has(words)) return;
    told.add(words);
    options.onError(error, 'chat-host:scheduled-restart');
  };
  const alone = (): boolean => !closed && servesAlone(options.owner);

  const chatsIn = async (scope: Scope): Promise<WaitingChat[]> => {
    const repository = options.getRepository();
    if (!repository) return [];
    const { records } = new ChatTurnLaunchAttemptsView(
      await repository.getTurnLaunchAttempts(scope),
      0,
    ).toLedger();
    const { runtimeByChatId } = await repository.getState(
      scope,
      {},
      { initializeIfMissing: false },
    );
    return [
      ...new Set([
        ...records.filter(takenBeforeCrash).map(({ chatId }) => chatId),
        ...Object.keys(runtimeByChatId).filter(
          (chatId) =>
            (runtimeByChatId[chatId]?.queuedMessages?.length ?? 0) > 0,
        ),
      ]),
    ].map((chatId) => ({ ...scope, chatId }));
  };

  const mayHoldOurs = async (
    repository: Repository,
    target: WaitingChat,
  ): Promise<boolean> => {
    const { chatId } = target;
    const { runtimeByChatId } = await repository.getState(
      target,
      { chatIds: [chatId] },
      { initializeIfMissing: false },
    );
    const rows = runtimeByChatId[chatId]?.queuedMessages ?? [];
    if (rows.some((row) => serviceSent(target, row))) return true;
    return new ChatTurnLaunchAttemptsView(
      await repository.getTurnLaunchAttempts(target),
      0,
    )
      .toLedger()
      .records.some(
        (record) => record.chatId === chatId && takenBeforeCrash(record),
      );
  };

  const settle = async (
    target: WaitingChat,
  ): Promise<{ readonly later: boolean; readonly woke?: Promise<void> }> => {
    const { projectId, worktreeId, chatId } = target;
    const scope = { projectId, worktreeId };
    const repository = options.getRepository();
    if (!repository) return { later: true };
    if (!(await mayHoldOurs(repository, target))) return { later: false };
    await options.recover(scope, chatId);
    const state = await repository.getState(
      scope,
      { chatIds: [chatId] },
      { initializeIfMissing: false },
    );
    const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
    const runtime = state.runtimeByChatId[chatId];
    const rows = runtime ? rowsInOrder(runtime) : [];
    if (!tab || tab.kind === 'file' || tab.readOnly || chatStopped(state, tab))
      return { later: false };
    const view = new ChatTurnLaunchAttemptsView(
      await repository.getTurnLaunchAttempts(scope),
      0,
    );
    const ours = rows.flatMap((row) => {
      const record = savedSend(target, row, view);
      return record && !record.queuedBehindHost ? [{ row, record }] : [];
    });
    if (ours.length === 0) return { later: false };
    const wakeWouldStartOthers = ours.length < rows.length;
    if (
      wakeWouldStartOthers &&
      rows.some(({ enqueuedAtMs }) => enqueuedAtMs >= options.startedAt)
    )
      return { later: false };
    if (wakeWouldStartOthers) {
      let later = false;
      for (const { row, record } of ours) {
        if (!alone()) return { later: true };
        if (!(await options.end(scope, record, row.id, OTHERS_WAIT)))
          later = true;
      }
      return { later };
    }
    const ownerNow = await options.ownerNow(projectId);
    const place = { ...scope, dataRoot: options.dataRoot };
    for (const { row, record } of ours) {
      const verdict = await startVerdict({
        tab,
        row,
        record,
        ownerNow,
        standing: options.standing,
      });
      if (
        verdict === 'waits' ||
        (verdict === 'starts' &&
          (await isHeld(place, state, tab, row.request, options.now(), true)))
      )
        return { later: true };
      if (!alone()) return { later: true };
      if (verdict === 'starts') {
        const woke = Promise.resolve(options.wake(target));
        woke.catch(() => undefined);
        return { later: false, woke };
      }
      if (!(await options.end(scope, record, row.id, verdict.ends)))
        return { later: true };
    }
    return { later: false };
  };

  const orLater = (run: () => Promise<boolean>): Promise<boolean> =>
    run().catch((error: unknown) => {
      report(error);
      return true;
    });
  const settleChat = (target: WaitingChat): Promise<boolean> =>
    orLater(async () => {
      const settled = await options.admit(target, () => settle(target));
      await settled.woke;
      return settled.later;
    });
  const settleAll = async (): Promise<boolean> => {
    let later = false;
    const missed = (error: unknown): void => {
      later = true;
      report(error);
    };
    for await (const found of find(options.dataRoot, missed)) {
      if (!alone()) return true;
      const { projectId, worktreeId } = found;
      if (classifyChatScopeProject(projectId) !== 'workspace') continue;
      const settled = await orLater(async () => {
        const chats =
          'chatId' in found
            ? [found]
            : await chatsIn({ projectId, worktreeId });
        let again = false;
        for (const target of chats) again = (await settleChat(target)) || again;
        return again;
      });
      later ||= settled;
    }
    return later;
  };

  const lookIn = (ms: number): void => {
    if (closed) return;
    timer = setTimeout(() => {
      void look().catch(report);
    }, ms);
    timer.unref?.();
  };
  async function look(): Promise<void> {
    if (closed) return;
    if (!alone()) {
      lookIn(LOOK_MS);
      return;
    }
    if (!(await orLater(settleAll))) return;
    againMs = Math.min(againMs * 2, AGAIN_MAX_MS);
    lookIn(againMs);
  }
  lookIn(LOOK_MS);

  return {
    dispose: () => {
      closed = true;
      clearTimeout(timer);
    },
  };
}
