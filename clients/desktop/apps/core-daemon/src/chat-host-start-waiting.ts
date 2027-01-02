import { isWorkflowAssistantProject } from './chat-host-workflow-scopes';
import {
  isAgentTurnSend,
  isDaemonQueuedAgentRow,
} from './chat-turn-launch-features';
import { readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { lstat } from '@canopy/core-runtime/node/chat/storage/confined-fs';
import { machineSlots } from '@canopy/core-runtime/node/concurrency';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  isStorageKeyUnread,
  worktreeIdForStorageKey,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { CoreChatTurnLaunchIntentSchema } from '@canopy/protocol/canopy-core';
import { isRetiredCodeReviewChatScope } from '@canopy/protocol/retired-chat-scopes';
import {
  botIdForProjectId,
  isWorkflowAssistantScopeId,
} from '@canopy/protocol/chat-targets';
import type { DaemonChatBotArchiveStates } from './chat-bot-archive-state';
import {
  ChatTurnLaunchAttemptsView,
  chatStorageScopeIds,
  readChatStorageDiscoveryIndex,
  retiredChatScopeReason,
  type ChatTurnLaunchAttemptRecord,
} from './chat-host-ports';
import {
  isHostDelivery,
  queueRequestForChat,
  QueueRecoveryError,
  queuedPromptMutations,
  returnedQueueRowMutations,
  underOwnWorktreeId,
  type DaemonChatQueueExecutionSeam,
} from './chat-host-queue';
import { assertNoSymlinkChain } from './chat-host-reads';
import { queuedRepoId, queuedRowLaunch } from './chat-queued-row-intent';
import {
  chatStopped,
  heldApartFromLimit,
  isServiceSentAttempt,
  needsMainsChecks,
  onlyAScheduleSent,
  onlyAWatcherSent,
  rollbackHolds,
  rowRootId,
  rowIsAgents,
  usageLimitHeldUntil,
  usageLimitTurn,
  waitsOnItsSender,
} from './chat-queued-row-sender';
import type { DaemonChatTurnAttempts } from './chat-turn-launch';
import { startNoticeId } from './chat-turn-starter';

type Scope = { readonly projectId: string; readonly worktreeId: string };
export type WaitingChat = Scope & { readonly chatId: string };
export type WaitingScope = Scope & { readonly journalOnly: true };
export type RunningScope = Scope & { readonly showsTurn: true };
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type QueuedRow = NonNullable<
  ChatState['runtimeByChatId'][string]['queuedMessages']
>[number];

export function withDispatchNotice(
  execution: DaemonChatQueueExecutionSeam,
  finished: (target: WaitingChat) => void,
  held: WaitingChatStarter['held'],
  dequeued: WaitingChatStarter['dequeued'],
  checking: WaitingChatStarter['checking'],
): DaemonChatQueueExecutionSeam {
  return {
    ...execution,
    onSenderHold: held,
    onNoDispatch: finished,
    onDequeue: dequeued,
    onDrain: checking,
    dispatch: async (request, ...rest) => {
      const { projectId, worktreeId, chatId } = request;
      const over = dequeued({ projectId, worktreeId, chatId });
      try {
        return await execution.dispatch(request, ...rest);
      } finally {
        over?.();
      }
    },
  };
}

export interface DaemonDesktopOwnerPresence {
  subscribed(): boolean;
  standsIn?(): boolean;
  onSubscribed(listener: () => void): () => void;
}

const START_SLOTS = {
  min: 2,
  max: 6,
  cpusPerSlot: 4,
  memoryBytesPerSlot: 4 * 1024 ** 3,
};
export const START_SETTLE_MS = 15_000;
export const START_LIMIT_MS = 5 * 60_000;
const RESET_CHECK_MS = 60_000;
const RECHECK_MS = 100;
const UNREAD_LIST_CHECK_MS = 5_000;

const CHAT_ROOTS = ['workspaces', 'app-workspaces'] as const;

const LIVE: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'completing',
  'awaiting_input',
]);

const listsWaitingRow = (runtime: unknown): boolean =>
  isRecord(runtime) &&
  [runtime.queuedMessageIds, runtime.queuedMessages].some(
    (rows) => Array.isArray(rows) && rows.length > 0,
  );

const showsTurn = (runtime: unknown): boolean =>
  isRecord(runtime) &&
  (LIVE.has(String(runtime.status)) ||
    (isRecord(runtime.turn) && isRecord(runtime.turn.current)));

function showsOpenAttempt(
  stored: unknown,
  tabs: readonly Record<string, unknown>[],
): boolean {
  let records: readonly ChatTurnLaunchAttemptRecord[];
  try {
    ({ records } = new ChatTurnLaunchAttemptsView(stored, 0).toLedger());
  } catch {
    return false;
  }
  return records.some((record) => {
    const { state, chatId, messageId, queueEntryId, agentSend } = record;
    const tab = tabs.find(({ id }) => id === chatId);
    if (!tab) return false;
    if (state === 'claimed' || state === 'accepted') return true;
    return (
      state === 'admitted' &&
      queueEntryId === undefined &&
      (agentSend === undefined || isAgentTurnSend(record)) &&
      tab.lastAcceptedUserMessageId !== messageId &&
      ![tab.turnEnds, tab.unacceptedTurnEnds].some(
        (ends) => isRecord(ends) && ends[messageId] !== undefined,
      )
    );
  });
}

async function holdsJournalWrite(
  directory: string,
  key: string,
): Promise<boolean> {
  try {
    const file = await lstat(
      join(directory, 'chat-storage-v2', key, 'metadata-journal.jsonl'),
    );
    return file.isFile() && file.size > 0;
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function* findWaitingChats(
  dataRoot: string,
  onError: (error: unknown) => void,
): AsyncGenerator<WaitingChat | WaitingScope | RunningScope> {
  const root = await realpath(dataRoot);
  for (const family of CHAT_ROOTS) {
    let projects: string[];
    try {
      if (!(await assertNoSymlinkChain(dataRoot, [family], 'directory', root)))
        continue;
      projects = (
        await readdir(join(dataRoot, family), { withFileTypes: true })
      )
        .filter((entry) => !entry.isFile())
        .map(({ name }) => name)
        .sort();
    } catch (error) {
      onError(error);
      continue;
    }
    for (const projectId of projects) {
      const segments = [family, projectId];
      const directory = join(dataRoot, ...segments);
      let keys: string[];
      try {
        if (
          !(await assertNoSymlinkChain(
            dataRoot,
            [...segments, 'chat-storage-manifests'],
            'directory',
            root,
          )) ||
          !(await assertNoSymlinkChain(
            dataRoot,
            [...segments, 'chat-storage-v2'],
            'directory',
            root,
          ))
        )
          continue;
        keys = await chatStorageScopeIds(directory);
      } catch (error) {
        onError(error);
        continue;
      }
      for (const key of keys) {
        if (isWorkflowAssistantScopeId(key)) continue;
        await new Promise<void>((resolve) => setImmediate(resolve));
        try {
          if (
            !(await assertNoSymlinkChain(
              dataRoot,
              [...segments, 'chat-storage-v2', key],
              'directory',
              root,
            ))
          )
            continue;
          const read = (): ReturnType<typeof readChatStorageDiscoveryIndex> =>
            readChatStorageDiscoveryIndex(directory, key, {
              launchAttempts: true,
            });
          const { runtimeByChatId, tabs, pendingJournal, turnLaunchAttempts } =
            await read().catch(read);
          const worktreeId = worktreeIdForStorageKey(projectId, key);
          if (
            pendingJournal ||
            Object.values(runtimeByChatId).some(showsTurn) ||
            showsOpenAttempt(turnLaunchAttempts, tabs)
          ) {
            yield { projectId, worktreeId, showsTurn: true };
            continue;
          }
          const waiting = Object.entries(runtimeByChatId).filter(
            ([, runtime]) => listsWaitingRow(runtime),
          );
          for (const [chatId] of waiting)
            yield { projectId, worktreeId, chatId };
          if (waiting.length === 0 && (await holdsJournalWrite(directory, key)))
            yield { projectId, worktreeId, journalOnly: true };
        } catch (error) {
          onError(error);
        }
      }
    }
  }
}

export function rowsInOrder(
  runtime: ChatState['runtimeByChatId'][string],
): QueuedRow[] {
  const order = runtime.queuedMessageIds ?? [];
  const place = (row: QueuedRow): number => {
    const index = order.indexOf(row.id);
    if (index >= 0) return index;
    return row.dispatching === true ? -1 : order.length;
  };
  return [...(runtime.queuedMessages ?? [])].sort(
    (a, b) => place(a) - place(b),
  );
}

export interface WaitingChatStarterOptions {
  readonly dataRoot: string;
  readonly startsAtOnce?: number;
  readonly owner: DaemonDesktopOwnerPresence;
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly botArchiveState?: DaemonChatBotArchiveStates;
  readonly rootOf?: (scope: Scope, repoId?: string) => Promise<string | null>;
  readonly runsPairedRow: (target: WaitingChat, rowId: string) => boolean;
  readonly dispatchingHere?: (target: WaitingChat) => string | undefined;
  readonly admit: <T>(scope: Scope, run: () => Promise<T>) => Promise<T>;
  readonly offersServed?: () => boolean;
  readonly giveToMain?: DaemonChatTurnAttempts['giveToMain'];
  readonly returnTaken?: (scope: Scope) => Promise<void>;
  readonly endCanceled?: (
    target: WaitingChat,
    rows: readonly QueuedRow[],
  ) => Promise<'ended' | 'nothing' | 'waits'>;
  readonly wake: (target: WaitingChat) => void | Promise<void>;
  readonly offer: (target: WaitingChat) => void | Promise<void>;
  readonly onError: (error: unknown, context: string) => void;
  readonly find?: typeof findWaitingChats;
  readonly settleMs?: number;
  readonly limitMs?: number;
  readonly now?: () => number;
}

export interface WaitingChatStarter {
  noteWaiting(target: WaitingChat): void;
  startRefused(
    target: WaitingChat,
    run: (signal?: AbortSignal) => Promise<boolean>,
  ): void;
  dequeued: NonNullable<DaemonChatQueueExecutionSeam['onDequeue']>;
  checking: NonNullable<DaemonChatQueueExecutionSeam['onDrain']>;
  dispatched(target: WaitingChat): void;
  held: NonNullable<DaemonChatQueueExecutionSeam['onSenderHold']>;
  dispose(): void;
}

interface ScopeRetry {
  readonly ms: number;
  readonly only?: ReadonlySet<string>;
  readonly returned?: true;
}

const staysAsleep = ({ projectId, worktreeId }: Scope): boolean =>
  !isRetiredCodeReviewChatScope(projectId) &&
  retiredChatScopeReason(projectId, worktreeId) !== null;

const keyOf = ({ projectId, worktreeId, chatId }: WaitingChat): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

export function createWaitingChatStarter(
  options: WaitingChatStarterOptions,
): WaitingChatStarter {
  const settleMs = options.settleMs ?? START_SETTLE_MS;
  const limitMs = options.limitMs ?? START_LIMIT_MS;
  const starting = new Map<string, () => void>();
  const queued = new Set<string>();
  let free = options.startsAtOnce ?? machineSlots(START_SLOTS);
  const waitingForPlace: (() => void)[] = [];
  const recheckMs = new Map<string, number>();
  const resets = new Map<string, ReturnType<typeof setTimeout>>();
  const scopeRetries = new Set<ReturnType<typeof setTimeout>>();
  let connection = 0;
  let closed = false;
  let scanning = false;
  let again = false;

  const report = (error: unknown): void =>
    options.onError(error, 'chat-host:start-waiting');

  const mayRun = async (
    repository: ChatStateV2Repository,
    target: WaitingChat,
    row: QueuedRow,
    record: ChatTurnLaunchAttemptRecord | undefined,
  ): Promise<boolean> => {
    const { userMessageId } = row.request;
    const agentRow = record && isDaemonQueuedAgentRow(record, target);
    if (!record) {
      if (await repository.hasMessage(target, target.chatId, userMessageId))
        return false;
      const root = await options.rootOf?.(target, queuedRepoId(row.request));
      const launch = root ? queuedRowLaunch(row.request, root) : undefined;
      return (
        launch !== undefined &&
        (launch.forMain === undefined ||
          (launch.forMain === 'files' && options.offersServed?.() === false))
      );
    }
    if (
      record.queueEntryId !== row.id ||
      (record.agentSend && !agentRow) ||
      record.remoteBridge ||
      record.pairedSender ||
      !CoreChatTurnLaunchIntentSchema.safeParse(record.intent).success
    )
      return false;
    if (record.state === 'admitted') return record.claim === undefined;
    if (record.state === 'parked') return true;
    return record.state === 'claimed' && record.claim?.host === undefined;
  };

  const otherAttemptOpen = (
    view: ChatTurnLaunchAttemptsView,
    chatId: string,
    messageId: string,
    record: ChatTurnLaunchAttemptRecord | undefined,
  ): boolean =>
    view
      .toLedger()
      .records.some(
        (each) =>
          each.chatId === chatId &&
          each.messageId === messageId &&
          each.attemptRef !== record?.attemptRef &&
          (each.state === 'claimed' || each.state === 'accepted'),
      );

  const neverHandedOver = (
    { tabsFile }: ChatState,
    chatId: string,
    { request, remoteCommandId }: QueuedRow,
    startLineSaved = false,
  ): boolean => {
    const tab = tabsFile.tabs.find(
      ({ id, kind }) => id === chatId && kind !== 'file',
    );
    const { userMessageId } = request;
    return (
      tab !== undefined &&
      request.remoteInput !== true &&
      remoteCommandId === undefined &&
      (onlyAScheduleSent(request) || onlyAWatcherSent(request)) &&
      !tab.messages.some(({ id }) => id === userMessageId) &&
      tab.messages.some(({ id }) => id === startNoticeId(userMessageId)) ===
        startLineSaved &&
      tab.lastAcceptedUserMessageId !== userMessageId &&
      tab.turnEnds?.[userMessageId] === undefined &&
      tab.unacceptedTurnEnds?.[userMessageId] === undefined
    );
  };

  const waitsForItsStart = (
    record: ChatTurnLaunchAttemptRecord,
    { id, request }: QueuedRow,
  ): boolean =>
    record.queueEntryId === id &&
    ((record.state === 'admitted' && !record.claim) ||
      (record.state === 'parked' &&
        onlyAScheduleSent(request) &&
        isServiceSentAttempt(record)));

  const putBackCutOff = async (
    repository: ChatStateV2Repository,
    { projectId, worktreeId, chatId }: WaitingChat,
    { id, request: { userMessageId: messageId } }: QueuedRow,
  ): Promise<boolean> => {
    let returned = false;
    await repository.transactWith(
      { projectId, worktreeId },
      (current, _revision, { turnLaunchAttempts: view }) => {
        returned = false;
        const row = current.runtimeByChatId[chatId]?.queuedMessages?.find(
          (each) => each.id === id,
        );
        const record = view?.forMessage(chatId, messageId);
        const keepsText =
          !record && !!row && neverHandedOver(current, chatId, row, true);
        if (
          !view ||
          row?.dispatching !== true ||
          row.request.userMessageId !== messageId ||
          current.runtimeByChatId[chatId]?.status === 'cancelled' ||
          !(record
            ? waitsForItsStart(record, row)
            : keepsText || neverHandedOver(current, chatId, row)) ||
          otherAttemptOpen(view, chatId, messageId, record) ||
          options.dispatchingHere?.({ projectId, worktreeId, chatId }) ===
            messageId
        )
          return [];
        const place = { chatId, messageId, queueEntryId: id };
        const mutations = keepsText
          ? queuedPromptMutations(
              current,
              { projectId, worktreeId },
              place,
              'launch',
            )
          : returnedQueueRowMutations(current, place, undefined);
        returned = mutations !== undefined && mutations.length > 0;
        return mutations ?? [];
      },
      {
        source: 'automation',
        chatIds: [chatId],
        fullTranscript: true,
      },
    );
    return returned;
  };

  const resumeStoppedQueue = async (
    repository: ChatStateV2Repository,
    { projectId, worktreeId, chatId }: WaitingChat,
  ): Promise<boolean> => {
    const scope = { projectId, worktreeId };
    let resumed = false;
    await repository.transactWith(
      scope,
      (current, _revision, { turnLaunchAttempts: view }) => {
        resumed = false;
        const runtime = current.runtimeByChatId[chatId];
        const tab = current.tabsFile.tabs.find(
          ({ id, kind }) => id === chatId && kind !== 'file',
        );
        const rows = runtime?.queuedMessages ?? [];
        const stopped = rows.filter(({ dispatching }) => dispatching === true);
        if (
          !view ||
          !tab ||
          runtime?.status !== 'cancelled' ||
          runtime.turn?.current !== undefined ||
          options.dispatchingHere?.({ ...scope, chatId }) !== undefined ||
          view.floor > 0 ||
          view.toLedger().records.some((each) => each.chatId === chatId) ||
          stopped.some(
            ({ request }) =>
              tab.turnEnds?.[request.userMessageId]?.outcome !== 'cancelled',
          ) ||
          !rows.some(
            ({ id, request, remoteCommandId }) =>
              runtime.queuedMessageIds.includes(id) &&
              request.remoteInput !== true &&
              remoteCommandId === undefined,
          )
        )
          return [];
        resumed = true;
        return [
          ...stopped.flatMap(({ id, request }) =>
            queuedPromptMutations(
              current,
              scope,
              { chatId, messageId: request.userMessageId, queueEntryId: id },
              'launch',
            ).filter(({ type }) => type === 'message.upserted'),
          ),
          {
            type: 'runtime.patched' as const,
            chatId,
            runtime: {
              ...runtime,
              status: 'queued' as const,
              queuedMessages: rows.filter((row) => !stopped.includes(row)),
            },
          },
        ];
      },
      { source: 'automation', chatIds: [chatId], fullTranscript: true },
    );
    return resumed;
  };

  const lookAgain = (target: WaitingChat, delay: number): void => {
    const key = keyOf(target);
    clearTimeout(resets.get(key));
    if (closed) return;
    const timer = setTimeout(() => {
      resets.delete(key);
      if (closed || !options.owner.subscribed()) return;
      if (starting.has(key)) lookAgain(target, RECHECK_MS);
      else void enqueue(target).catch(report);
    }, delay);
    timer.unref?.();
    resets.set(key, timer);
  };

  const startOf = async (
    target: WaitingChat,
  ): Promise<WaitingChatStarterOptions['wake'] | undefined> => {
    const { projectId, worktreeId, chatId } = target;
    const recheck = recheckMs.get(keyOf(target)) ?? RECHECK_MS;
    recheckMs.delete(keyOf(target));
    const lookAgainLater = (): void => {
      recheckMs.set(keyOf(target), Math.min(recheck * 2, RESET_CHECK_MS));
      lookAgain(target, recheck);
    };
    const read = async <T>(from: () => Promise<T>): Promise<T> => {
      try {
        return await from();
      } catch (error) {
        lookAgainLater();
        throw error;
      }
    };
    const repository = options.getRepository();
    if (!repository || staysAsleep(target)) return undefined;
    const botId = botIdForProjectId(projectId);
    const { botArchiveState } = options;
    if (
      botId !== null &&
      botArchiveState &&
      (await read(() => botArchiveState(botId))) !== 'active'
    )
      return undefined;
    const { dataRoot } = options;
    const scope = { projectId, worktreeId };
    const place = { ...scope, dataRoot };
    const state = await read(() =>
      repository.getState(scope, { chatIds: [chatId] }),
    );
    const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
    const runtime = state.runtimeByChatId[chatId];
    if (isRetiredCodeReviewChatScope(projectId))
      return runtime &&
        !LIVE.has(runtime.status) &&
        rowsInOrder(runtime).length > 0
        ? options.wake
        : undefined;
    if (tab && runtime && options.endCanceled) {
      const left = await options.endCanceled(target, rowsInOrder(runtime));
      if (left === 'ended') return startOf(target);
      if (left === 'waits') lookAgainLater();
    }
    if (
      !tab ||
      tab.kind === 'file' ||
      !runtime ||
      tab.staleSessionDetected !== undefined ||
      tab.aiCreditsNoBillingSource !== undefined
    )
      return undefined;
    if (runtime.status === 'cancelled') {
      const resumed = await repository
        .getTurnLaunchAttempts(scope)
        .then(() => resumeStoppedQueue(repository, target))
        .catch((error: unknown) => {
          lookAgainLater();
          throw error;
        });
      return resumed ? startOf(target) : undefined;
    }
    if (LIVE.has(runtime.status) || runtime.turn?.current !== undefined)
      return undefined;
    const saved = rowsInOrder(runtime);
    if (saved.some((row) => row.authenticationAttemptId !== undefined))
      return undefined;
    const rows = saved.flatMap((row) => {
      const request = queueRequestForChat(row.request, target);
      return request ? [{ ...row, request }] : [];
    });
    let next: QueuedRow | undefined;
    for (const row of rows) {
      if (isHostDelivery(row.request) || row.remoteCommandId !== undefined)
        continue;
      if (row.request.remoteInput !== true) {
        next = row;
        break;
      }
      if (options.runsPairedRow(target, row.id)) return undefined;
    }
    if (!next) return undefined;
    let retryAgent = false;
    if (options.offersServed?.() && waitsOnItsSender(next.request)) {
      const waiting = rows.slice(rows.indexOf(next));
      const selected = await read(() =>
        usageLimitTurn(
          place,
          state,
          chatId,
          waiting,
          (options.now ?? Date.now)(),
          true,
        ),
      );
      retryAgent =
        !!selected &&
        'retry' in selected &&
        selected.retry &&
        rowIsAgents(next.request);
      if (selected && 'rowId' in selected) {
        next = rows.find(({ id }) => id === selected.rowId);
        if (!next) return undefined;
      }
    }
    const byHost = isWorkflowAssistantProject(projectId)
      ? options.wake
      : options.offer;
    const { userMessageId } = next.request;
    const view = new ChatTurnLaunchAttemptsView(
      await read(() => repository.getTurnLaunchAttempts(scope)),
      0,
    );
    const record = view.forMessage(chatId, userMessageId);
    if (otherAttemptOpen(view, chatId, userMessageId, record)) return undefined;
    const { request } = next;
    const findHold = async (): Promise<boolean> => {
      const now = (options.now ?? Date.now)();
      const heldUntil = await usageLimitHeldUntil(place, tab, now);
      if (heldUntil === undefined) {
        if (!(await rollbackHolds(dataRoot, request)))
          return await heldApartFromLimit(dataRoot, state, tab, request);
        lookAgainLater();
        return true;
      }
      lookAgain(
        target,
        Math.max(
          RECHECK_MS,
          Math.min(heldUntil - (options.now ?? Date.now)(), RESET_CHECK_MS),
        ),
      );
      return true;
    };
    const held = (): Promise<boolean> => read(findHold);
    if (
      ((record?.state === 'admitted' && record.claim === undefined) ||
        record?.state === 'parked') &&
      record.queuedBehindHost !== undefined &&
      record.queueEntryId === next.id &&
      !record.pairedSender &&
      !record.remoteBridge
    )
      return waitsOnItsSender(next.request) &&
        (options.offersServed?.() ? chatStopped(state, tab) : await held())
        ? undefined
        : byHost;
    const agentRow =
      record?.queueEntryId === next.id && isDaemonQueuedAgentRow(record, scope);
    if (
      waitsOnItsSender(next.request) &&
      next.dispatching === true &&
      !agentRow
    ) {
      const back = await putBackCutOff(repository, target, next).catch(
        (error: unknown) => {
          lookAgainLater();
          throw error;
        },
      );
      if (back) return startOf(target);
      lookAgainLater();
      return undefined;
    }
    if (!needsMainsChecks(next.request, rowRootId(record)) || agentRow) {
      if (waitsOnItsSender(next.request) && (await held())) return undefined;
    } else {
      const recovering =
        options.offersServed?.() &&
        rowIsAgents(next.request) &&
        (!record ||
          (record.queueEntryId === next.id &&
            !record.pairedSender &&
            !record.remoteBridge &&
            (record.state === 'parked' ||
              (record.state === 'admitted' && !record.claim))));
      if (
        recovering &&
        !chatStopped(state, tab) &&
        (retryAgent || (await held()))
      )
        return options.wake;
      if (
        !options.giveToMain ||
        (recovering ? chatStopped(state, tab) : await held()) ||
        closed ||
        !options.owner.subscribed()
      )
        return undefined;
      const given = await options.giveToMain(next.request, next.id);
      if (given === 'marked') return byHost;
      if (given === 'held') return options.wake;
      if (given === 'ended')
        return rows.length === 1 ? options.wake : startOf(target);
      if (given !== 'ordinary') return undefined;
    }
    const row = next;
    if (!(await read(() => mayRun(repository, target, row, record))))
      return undefined;
    return record?.queuedBehindHost ? byHost : options.wake;
  };

  type Run = (
    target: WaitingChat,
    signal: AbortSignal,
    inPlace: () => boolean,
  ) => Promise<boolean>;
  const start: Run = async (target, _signal, inPlace) => {
    try {
      const woke = await options.admit(target, async () => {
        const run = await startOf(target);
        if (!run || closed || !options.owner.subscribed()) return undefined;
        if (!inPlace()) {
          void enqueue(target).catch(report);
          return undefined;
        }
        return { loaded: run(target) };
      });
      await woke?.loaded;
      return woke !== undefined;
    } catch (error) {
      report(error);
      return false;
    }
  };

  const place = (): Promise<void> => {
    if (free > 0) {
      free -= 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => waitingForPlace.push(resolve));
  };
  const leavePlace = (): void => {
    const next = waitingForPlace.shift();
    if (next) next();
    else free += 1;
  };

  type RetryDrain = Parameters<
    NonNullable<ReturnType<WaitingChatStarter['held']>>
  >[0];
  const missed = new Map<string, { target: WaitingChat; drain: RetryDrain }>();
  const drains = new Map<string, Set<{ checked?: () => void }>>();
  const pending = new Set<AbortController>();
  const dispatching = new Map<() => void, () => void>();
  const woken = new Map<
    () => void,
    { readonly begin: () => void; readonly check: () => () => void }
  >();

  const startInPlace = async (
    target: WaitingChat,
    drain: RetryDrain | undefined,
    run: Run,
  ): Promise<void> => {
    const key = keyOf(target);
    try {
      if (closed || !options.owner.subscribed() || starting.has(key)) return;
      if (drain) missed.delete(key);
      let resolveSlot: () => void;
      const slot = new Promise<void>((resolve) => {
        resolveSlot = resolve;
      });
      const controller = new AbortController();
      const done = (): void => {
        if (starting.get(key) !== done) return;
        clearTimeout(timer);
        clearTimeout(limit);
        starting.delete(key);
        dispatching.delete(done);
        woken.delete(done);
        pending.delete(controller);
        resolveSlot();
      };
      const settleIn = (ms: number): ReturnType<typeof setTimeout> => {
        const settling = setTimeout(() => {
          controller.abort();
          done();
        }, ms);
        settling.unref?.();
        return settling;
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      let limit: ReturnType<typeof setTimeout> | undefined;
      const limitWork = (): void => {
        clearTimeout(limit);
        limit = setTimeout(() => {
          if (!closed)
            report(new Error('A waiting chat gave no answer to its start.'));
          done();
        }, limitMs);
        limit.unref?.();
      };
      starting.set(key, done);
      if (drain) {
        timer = settleIn(settleMs);
        pending.add(controller);
        void drain({
          signal: controller.signal,
          restoring: (): void => dispatching.get(done)?.(),
          begin: (): void => {
            clearTimeout(timer);
            limitWork();
            dispatching.set(done, () => {
              dispatching.delete(done);
              clearTimeout(limit);
              timer = setTimeout(done, settleMs);
              timer.unref?.();
            });
            pending.delete(controller);
          },
        })
          .catch(report)
          .finally(() => {
            done();
            if (controller.signal.aborted && !closed)
              void enqueue(target, drain).catch(report);
          });
      } else {
        pending.add(controller);
        let checks = 0;
        let idleLeft = settleMs;
        let idleSince = 0;
        const check = (): (() => void) => {
          if (checks === 0 && timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
            idleLeft -= Date.now() - idleSince;
          }
          checks += 1;
          return () => {
            checks -= 1;
            if (checks > 0 || !woken.has(done)) return;
            idleSince = Date.now();
            timer = settleIn(Math.max(0, idleLeft));
          };
        };
        woken.set(done, {
          check,
          begin: () => {
            clearTimeout(timer);
            limitWork();
            woken.delete(done);
            pending.delete(controller);
            dispatching.set(done, done);
          },
        });
        limitWork();
        const checked = check();
        for (const each of drains.get(key) ?? []) each.checked = check();
        try {
          const answered = await Promise.race([
            run(target, controller.signal, () => starting.get(key) === done),
            slot.then(() => true),
          ]);
          if (!answered && !dispatching.has(done)) done();
        } finally {
          checked();
        }
      }
      await slot;
    } finally {
      leavePlace();
      const retry = missed.get(key);
      if (retry && !closed && options.owner.subscribed())
        void enqueue(retry.target, retry.drain).catch(report);
    }
  };

  const enqueue = async (
    target: WaitingChat,
    drain?: RetryDrain,
    run: Run = start,
  ): Promise<void> => {
    const key = keyOf(target);
    if (closed) return;
    if (drain) missed.set(key, { target, drain });
    if (!options.owner.subscribed()) return;
    if (queued.has(key) || starting.has(key)) return;
    queued.add(key);
    try {
      await place();
    } finally {
      queued.delete(key);
    }
    await startInPlace(target, drain && missed.get(key)?.drain, run);
  };

  const currentOwner = (owner: number): boolean =>
    !closed && owner === connection && options.owner.subscribed();

  const retryScope = (scope: Scope, owner: number, retry: ScopeRetry): void => {
    const timer = setTimeout(() => {
      scopeRetries.delete(timer);
      if (!currentOwner(owner)) return;
      void chatsOf(scope, owner, retry)
        .then((chats) => {
          if (!currentOwner(owner)) return;
          for (const target of chats)
            if (!retry.only || retry.only.has(target.chatId))
              void enqueue(target).catch(report);
        })
        .catch(report);
    }, retry.ms);
    timer.unref?.();
    scopeRetries.add(timer);
  };

  const chatsOf = async (
    scope: Scope,
    owner: number,
    retry?: ScopeRetry,
  ): Promise<WaitingChat[]> => {
    try {
      return await options.admit(scope, async () => {
        const repository = options.getRepository();
        if (!currentOwner(owner) || !repository || staysAsleep(scope))
          return [];
        let failed: ReadonlySet<string> | undefined;
        let again: ScopeRetry | undefined;
        try {
          await options.returnTaken?.(scope);
        } catch (error) {
          report(error);
          if (error instanceof QueueRecoveryError)
            failed = new Set(error.failures.keys());
          if (!retry?.returned)
            again = {
              ms: RECHECK_MS,
              ...(failed && { only: failed }),
              returned: true,
            };
        }
        if (!currentOwner(owner)) return [];
        const { runtimeByChatId } = await repository
          .getState(scope, {}, { initializeIfMissing: false })
          .catch((error: unknown) => {
            again = {
              ...retry,
              ms: retry ? Math.min(retry.ms * 2, RESET_CHECK_MS) : RECHECK_MS,
            };
            throw error;
          })
          .finally(() => {
            if (again && currentOwner(owner)) retryScope(scope, owner, again);
          });
        return Object.entries(runtimeByChatId)
          .filter(
            ([chatId, runtime]) =>
              !failed?.has(chatId) && listsWaitingRow(runtime),
          )
          .map(([chatId]) => ({ ...scope, chatId }));
      });
    } catch (error) {
      report(error);
      return [];
    }
  };

  const startFound = async (
    each: WaitingChat | WaitingScope | RunningScope,
    owner: number,
  ): Promise<void> => {
    const chats =
      'journalOnly' in each || 'showsTurn' in each
        ? await chatsOf(
            {
              projectId: each.projectId,
              worktreeId: each.worktreeId,
            },
            owner,
          )
        : [each];
    for (const target of chats) {
      if (!currentOwner(owner)) return;
      void enqueue(target).catch(report);
    }
  };

  const startOnceListed = (
    each: WaitingChat | WaitingScope | RunningScope,
    owner: number,
    ms = RECHECK_MS,
  ): void => {
    const timer = setTimeout(() => {
      scopeRetries.delete(timer);
      if (!currentOwner(owner)) return;
      const { projectId, worktreeId } = each;
      if (isStorageKeyUnread(projectId, worktreeId))
        return startOnceListed(
          each,
          owner,
          Math.min(ms * 2, UNREAD_LIST_CHECK_MS),
        );
      void startFound(
        { ...each, worktreeId: worktreeIdForStorageKey(projectId, worktreeId) },
        owner,
      ).catch(report);
    }, ms);
    timer.unref?.();
    scopeRetries.add(timer);
  };

  const scan = async (owner: number): Promise<void> => {
    const found = (options.find ?? findWaitingChats)(options.dataRoot, report);
    for await (const each of found) {
      if (!currentOwner(owner)) return;
      if (isStorageKeyUnread(each.projectId, each.worktreeId))
        startOnceListed(each, owner);
      else await startFound(each, owner);
      if (!currentOwner(owner)) return;
    }
  };

  const clearScopeRetries = (): void => {
    for (const timer of scopeRetries) clearTimeout(timer);
    scopeRetries.clear();
  };

  const connected = (): void => {
    if (closed) return;
    connection += 1;
    clearScopeRetries();
    for (const { target, drain } of missed.values())
      void enqueue(target, drain).catch(report);
    if (scanning) {
      again = true;
      return;
    }
    scanning = true;
    again = false;
    void scan(connection)
      .catch(report)
      .finally(() => {
        scanning = false;
        if (again) connected();
      });
  };

  const off = options.owner.onSubscribed(connected);
  if (options.owner.subscribed()) connected();
  return {
    noteWaiting: (target) => {
      if (!closed && options.owner.subscribed())
        void enqueue(underOwnWorktreeId(target)).catch(report);
    },
    startRefused: (target, run) => {
      if (!closed && options.owner.subscribed())
        void enqueue(target, undefined, (_target, signal) => run(signal)).catch(
          report,
        );
    },
    dequeued: (target) => {
      const done = starting.get(keyOf(target));
      if (!done) return undefined;
      woken.get(done)?.begin();
      return (): void => (dispatching.get(done) ?? done)();
    },
    checking: (target) => {
      const key = keyOf(target);
      const done = starting.get(key);
      const drain = { checked: done && woken.get(done)?.check() };
      const running = drains.get(key) ?? new Set();
      drains.set(key, running.add(drain));
      return (): void => {
        running.delete(drain);
        if (running.size === 0) drains.delete(key);
        drain.checked?.();
      };
    },
    dispatched: (target) => {
      const done = starting.get(keyOf(target));
      if (done) (dispatching.get(done) ?? done)();
    },
    held: (target) => {
      const done = starting.get(keyOf(target));
      if (!done) return undefined;
      done();
      return (drain): void => {
        if (closed) return;
        void enqueue(target, drain).catch(report);
      };
    },
    dispose: () => {
      closed = true;
      off();
      clearScopeRetries();
      for (const timer of resets.values()) clearTimeout(timer);
      resets.clear();
      recheckMs.clear();
      missed.clear();
      for (const controller of pending) controller.abort();
      for (const done of [...starting.values()])
        if (!dispatching.has(done)) done();
      for (const resume of waitingForPlace.splice(0)) resume();
    },
  };
}
