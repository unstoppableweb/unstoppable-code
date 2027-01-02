import type { SenderSelection } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  ChatTurnLaunchAttemptsView,
  type ChatTurnLaunchAttemptRecord,
  type PersistedChatTab,
} from './chat-host-ports';
import {
  queueRequestForChat,
  type DaemonChatQueueExecutionSeam,
} from './chat-host-queue';
import type {
  DaemonDesktopOwnerPresence,
  WaitingChat,
} from './chat-host-start-waiting';
import {
  isServiceSentMessageId,
  onlyAScheduleSent,
} from './chat-queued-row-sender';
import { SCHEDULED_SENDER_CHANGED } from './chat-scheduled-send';
import {
  chatTurnLaunchRefused,
  QueuedLaunchTriedAgainError,
} from './chat-turn-launch';
import {
  SCHEDULE_ENDS,
  SCHEDULE_UNREAD_RETRY_MS,
  type ScheduledStanding,
  type ScheduledStandingReader,
} from './chat-scheduled-standing';
import { chatRefusal, scheduledSendReason } from './pipeline-no-app-chat-send';

type Scope = Pick<WaitingChat, 'projectId' | 'worktreeId'>;
export type ScheduledRowRepository = Pick<
  ChatStateV2Repository,
  'getState' | 'getTurnLaunchAttempts'
>;
type ChatState = Awaited<ReturnType<ScheduledRowRepository['getState']>>;
export type QueuedRow = NonNullable<
  ChatState['runtimeByChatId'][string]['queuedMessages']
>[number];
type SentOwner = ChatTurnLaunchAttemptRecord['sentOwner'];

export const servesAlone = (
  owner: DaemonDesktopOwnerPresence | undefined,
): boolean =>
  owner !== undefined && !owner.subscribed() && owner.standsIn?.() === true;

export function serviceSent(
  target: WaitingChat,
  row: Pick<QueuedRow, 'request'>,
): boolean {
  const request = queueRequestForChat(row.request, target);
  return (
    request !== undefined &&
    onlyAScheduleSent(request) &&
    isServiceSentMessageId(request.userMessageId)
  );
}

export function savedSend(
  target: WaitingChat,
  row: QueuedRow,
  view: ChatTurnLaunchAttemptsView,
): ChatTurnLaunchAttemptRecord | undefined {
  if (!serviceSent(target, row) || (row.revision ?? 1) > 1) return undefined;
  const record = view.forMessage(target.chatId, row.request.userMessageId);
  return record?.queueEntryId === row.id &&
    (record.state === 'parked' ||
      (record.state === 'admitted' && record.claim === undefined)) &&
    record.automationRun === true &&
    record.sentOwner?.kind === 'personal' &&
    record.sentOwner.signIn !== undefined &&
    !record.queueRowEdited &&
    !record.remoteBridge &&
    !record.pairedSender
    ? record
    : undefined;
}

const signInOf = (owner: SentOwner): string | undefined =>
  owner?.kind === 'personal' ? owner.signIn : undefined;

function whyItEnds(
  tab: PersistedChatTab,
  sentOwner: SentOwner,
  ownerNow: SentOwner,
): string | undefined {
  const refusal = chatRefusal(tab);
  if (refusal) return scheduledSendReason(refusal);
  return ownerNow === undefined || signInOf(ownerNow) === signInOf(sentOwner)
    ? undefined
    : SCHEDULED_SENDER_CHANGED;
}

const standingOf = async (
  { request }: Pick<QueuedRow, 'request'>,
  { scheduledRun }: ChatTurnLaunchAttemptRecord,
  standing: ScheduledStandingReader,
): Promise<ScheduledStanding> => {
  const { nativeAutomationScheduleId: scheduleId } = request;
  return scheduledRun && scheduleId !== undefined
    ? standing(scheduleId, scheduledRun)
    : { ends: SCHEDULE_ENDS.changed };
};

async function findWaitingSend(
  repository: ScheduledRowRepository,
  target: WaitingChat,
  messageId: string,
): Promise<
  | {
      readonly tab: PersistedChatTab;
      readonly row: QueuedRow;
      readonly record: ChatTurnLaunchAttemptRecord;
    }
  | undefined
> {
  const { projectId, worktreeId, chatId } = target;
  const scope = { projectId, worktreeId };
  const { tabsFile, runtimeByChatId } = await repository.getState(scope, {
    chatIds: [chatId],
  });
  const tab = tabsFile.tabs.find(({ id }) => id === chatId);
  const row = runtimeByChatId[chatId]?.queuedMessages?.find(
    ({ request }) => request.userMessageId === messageId,
  );
  if (!tab || !row) return undefined;
  const view = new ChatTurnLaunchAttemptsView(
    await repository.getTurnLaunchAttempts(scope),
    0,
  );
  const record = savedSend(target, row, view);
  return record && { tab, row, record };
}

export const createStandingAtClaim =
  ({
    getRepository,
    standing,
  }: Pick<ScheduledStartCheck, 'getRepository' | 'standing'>) =>
  async (
    target: WaitingChat,
    messageId: string,
  ): Promise<ScheduledStanding> => {
    const repository = getRepository();
    if (!repository) return 'unread';
    try {
      const found = await findWaitingSend(repository, target, messageId);
      return found
        ? await standingOf(found.row, found.record, standing)
        : 'stands';
    } catch {
      return 'unread';
    }
  };

export type StartVerdict = 'starts' | 'waits' | { readonly ends: string };

export async function startVerdict({
  tab,
  row,
  record,
  ownerNow,
  standing,
}: {
  readonly tab: PersistedChatTab;
  readonly row: Pick<QueuedRow, 'request'>;
  readonly record: ChatTurnLaunchAttemptRecord;
  readonly ownerNow: SentOwner;
  readonly standing: ScheduledStandingReader;
}): Promise<StartVerdict> {
  const stands = await standingOf(row, record, standing);
  if (typeof stands === 'object') return stands;
  const ends = whyItEnds(tab, record.sentOwner, ownerNow);
  if (ends !== undefined) return { ends };
  return stands === 'unread' || ownerNow === undefined ? 'waits' : 'starts';
}

type Head = Pick<QueuedRow, 'id' | 'request'>;

const pressedRunNow = (head: Head): boolean =>
  Reflect.get(head, 'runNowGrant') !== undefined;

export interface ScheduledHolds {
  covers(target: WaitingChat, head: Head): boolean;
  note(
    target: WaitingChat,
    head: Head,
    selected: SenderSelection | undefined,
  ): void;
  holds(rowId: string): boolean;
}

export function createScheduledHolds(
  owner: DaemonDesktopOwnerPresence | undefined,
): ScheduledHolds {
  const held = new Map<string, string>();
  const keyOf = ({ projectId, worktreeId, chatId }: WaitingChat): string =>
    JSON.stringify([projectId, worktreeId, chatId]);
  return {
    covers: (target, head) =>
      (serviceSent(target, head) && !pressedRunNow(head)) ||
      (onlyAScheduleSent(head.request) && servesAlone(owner)),
    note: (target, head, selected) => {
      const starts =
        selected === undefined ||
        ('rowId' in selected && selected.rowId === head.id);
      if (starts) held.delete(keyOf(target));
      else held.set(keyOf(target), head.id);
    },
    holds: (rowId) => [...held.values()].includes(rowId),
  };
}

export interface ScheduledStartCheck {
  readonly getRepository: () => ScheduledRowRepository | undefined;
  readonly ownerAtStart: (projectId: string) => Promise<SentOwner>;
  readonly standing: ScheduledStandingReader;
  readonly end: (
    scope: Scope,
    record: ChatTurnLaunchAttemptRecord,
    rowId: string,
    reason: string,
  ) => Promise<boolean>;
  readonly startNextInQueue: (target: WaitingChat) => void;
  readonly lookAgainIn: (
    target: WaitingChat,
    row: { readonly queueEntryId: string; readonly messageId: string },
    ms: number,
  ) => void;
}

export function withScheduledStartCheck(
  execution: DaemonChatQueueExecutionSeam,
  options: ScheduledStartCheck,
): DaemonChatQueueExecutionSeam {
  const checkBeforeStart = async (
    target: WaitingChat,
    messageId: string,
  ): Promise<'starts' | 'ended'> => {
    const { projectId, worktreeId } = target;
    const scope = { projectId, worktreeId };
    const repository = options.getRepository();
    if (!repository) return 'starts';
    const found = await findWaitingSend(repository, target, messageId);
    if (!found) return 'starts';
    const { tab, row, record } = found;
    const verdict = await startVerdict({
      tab,
      row,
      record,
      ownerNow: await options.ownerAtStart(projectId),
      standing: options.standing,
    });
    if (verdict === 'starts') return 'starts';
    if (
      verdict !== 'waits' &&
      (await options.end(scope, record, row.id, verdict.ends))
    )
      return 'ended';
    options.lookAgainIn(
      target,
      { queueEntryId: row.id, messageId },
      SCHEDULE_UNREAD_RETRY_MS,
    );
    throw new QueuedLaunchTriedAgainError(
      chatTurnLaunchRefused('host_unavailable'),
      SCHEDULE_UNREAD_RETRY_MS,
    );
  };
  return {
    ...execution,
    dispatch: async (request, origin, fromQueue, authorization, ...rest) => {
      const { projectId, worktreeId, chatId } = request;
      const target = { projectId, worktreeId, chatId };
      if (
        onlyAScheduleSent(request) &&
        (await checkBeforeStart(target, request.userMessageId)) === 'ended'
      ) {
        options.startNextInQueue(target);
        return {
          kind: 'refused',
          reason: 'cancelled',
          dispatchOwner: authorization?.dispatchOwner ?? Symbol('unowned'),
          operationEpoch: authorization?.operationEpoch ?? 0,
        };
      }
      return execution.dispatch(
        request,
        origin,
        fromQueue,
        authorization,
        ...rest,
      );
    },
  };
}
