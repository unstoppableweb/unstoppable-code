import {
  isAgentsAnswer,
  isAgentTurnSend,
  projectAgentOf,
  REMOTE_PROMPT_NOT_STARTED,
} from './chat-turn-launch-features';
import { createHash, randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CORE_CHAT_TURN_RUN_KIND,
  type InterruptedChatRecorder,
  type InterruptedChatTurn,
} from '@canopy/core-runtime/node/agent/turns';
import { withoutTurnEnd } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-ends';
import {
  isRootUserTurnBoundary,
  withInterruptedTurn,
} from '@canopy/core-runtime/node/chat/state/lib/chat-turn-succession';
import {
  recordedTurnEnd,
  withTurnEnd,
} from '@canopy/core-runtime/node/chat/state/lib/chat-turn-ends';
import {
  buildPersistedTurnSettlement,
  endPersistedChatTurnForRestart,
  hasOpenPersistedChatTurn,
  persistedInterruptedSettlementTime,
  type PersistedTurnSettlementFacts,
} from '@canopy/core-runtime/node/chat/state/lib/persisted-chat-settle';
import { terminalRootTurns } from '@canopy/core-runtime/node/chat/state/lib/terminal-transcript-merge';
import {
  chatTurnEndStatus,
  emptiedTurn,
  replacedMarkMutations,
  workerTurnInputMutations,
} from './chat-turn-end-status';
import {
  endStoredTurn,
  endStoredWake,
  laterRunOf,
  turnCompleted,
} from './chat-turn-stored-end';
import { UNCONFIRMED_INPUT_REASON } from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  recordUnacceptedTurnEnds,
  unsentPromptErrorRow,
} from '@canopy/core-runtime/node/chat/state/services/chat-unaccepted-turn-ends';
import type {
  InterruptedUsageLimitEntry,
  UsageLimitedChatsStore,
} from '@canopy/core-runtime/node/chat/usage-limited-chats-store';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  ChatTurnLaunchAttemptsUnreadableError,
  ChatTurnLaunchAttemptsView,
  isUnclaimedAnswerAttempt,
  type ChatTurnLaunchAttemptRecord,
  type ChatTurnRunOutcome,
} from './chat-host-ports';
import {
  isDaemonChatQueuedRow,
  queuedPromptMutations,
  sameChatStorage,
  unclaimedAnswerMutations,
  type DaemonChatQueuedRow,
} from './chat-host-queue';
import type { UnsettledChat } from './chat-host-recovery';
import { getProviderForModel } from './chat-repository-port';
import type { DaemonChatMainHosted } from './chat-turn-main-hosted';
import { daemonTurnTimerId } from './chat-turn-wait-timer';
import { withInterruptedWake } from './chat-turn-wake';
import { turnEndsAfter } from './chat-turn-saved-ends';
import { latchOfUnrunLaunch, restoreTurnLatch } from './chat-turn-start-latch';
import { sentByScopedCaller } from './scoped-caller-families';

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type ChatCoreMutation = Awaited<
  ReturnType<Parameters<ChatStateV2Repository['transactWith']>[1]>
>[number];

const CHAT_NAMESPACES = ['chat_storage_v2', 'chat_storage_manifests'] as const;

export interface DaemonInterruptedChats {
  record(entries: readonly InterruptedUsageLimitEntry[]): Promise<void>;
  retract?(
    target: ScopeKey & { chatId: string },
    messageId: string,
  ): Promise<void>;
  retractStopped?(
    scope: ScopeKey,
    stopped: (chatId: string, messageId: string) => boolean,
  ): Promise<void>;
  hasRecord(chatId: string, userMessageId: string): Promise<boolean>;
}

export function createDaemonInterruptedChats(
  store: Pick<UsageLimitedChatsStore, 'list' | 'recordInterrupted' | 'clear'>,
): DaemonInterruptedChats {
  return {
    record: (entries) => store.recordInterrupted(entries),
    retract: async (target, messageId) => {
      await store.clear(target, { onlyShutdownMessage: messageId });
    },
    retractStopped: async ({ projectId, worktreeId }, stopped) => {
      const failures: unknown[] = [];
      for (const entry of await store.list(true))
        if (
          entry.resumeReason === 'app_shutdown' &&
          entry.projectId === projectId &&
          entry.worktreeId === worktreeId &&
          entry.interruptedUserMessageId !== undefined &&
          stopped(entry.chatId, entry.interruptedUserMessageId)
        )
          await store
            .clear(entry, {
              onlyShutdownMessage: entry.interruptedUserMessageId,
            })
            .catch((error: unknown) => failures.push(error));
      if (failures.length > 0) throw failures[0];
    },
    hasRecord: (chatId, userMessageId) =>
      store.list(true).then(
        (entries) =>
          entries.some(
            (entry) =>
              entry.resumeReason === 'app_shutdown' &&
              entry.chatId === chatId &&
              (entry.interruptedUserMessageId === undefined ||
                entry.interruptedUserMessageId === userMessageId),
          ),
        () => true,
      ),
  };
}

const RUNNING_STATUSES: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

const TERMINAL_TURN_STATES: ReadonlySet<string> = new Set([
  'starting',
  'running',
]);

export const DAEMON_CHAT_RECONCILE_RUN_LIMIT = 256;

const MUTATION_SOURCE = 'automation' as const;

type ChatTab = ChatState['tabsFile']['tabs'][number];
type ChatRuntime = NonNullable<ChatState['runtimeByChatId'][string]>;

function neverResumedFromHome({ projectId }: ScopeKey): boolean {
  return (
    isBotProjectId(projectId) ||
    projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    projectId === PIPELINE_EDITOR_PROJECT_ID
  );
}

function shutdownEntry(
  scope: ScopeKey,
  tab: ChatTab,
  turn: { readonly userMessageId?: string; readonly startedAt?: number },
  now: number,
): InterruptedUsageLimitEntry[] {
  if (neverResumedFromHome(scope)) return [];
  return [
    {
      ...scope,
      chatId: tab.id,
      provider:
        tab.providerType ??
        (tab.model ? getProviderForModel(tab.model) : undefined) ??
        'claude',
      detectedAt: now,
      resumeReason: 'app_shutdown',
      ...(turn.userMessageId !== undefined && {
        interruptedUserMessageId: turn.userMessageId,
      }),
      ...(turn.startedAt !== undefined && { turnStartedAt: turn.startedAt }),
      workspaceName: '',
      chatTitle: tab.title ?? '',
    },
  ];
}

export async function recordCutOffTurn(
  {
    interruptedChats,
    onError,
  }: Pick<SettleInterruptedChatsOptions, 'interruptedChats' | 'onError'>,
  scope: ScopeKey,
  state: ChatState,
  record: ChatTurnLaunchAttemptRecord | undefined,
  ending: readonly ChatCoreMutation[],
): Promise<void> {
  if (
    !interruptedChats ||
    record?.state !== 'ended' ||
    record.outcome !== 'interrupted' ||
    (record.wake && record.claim?.host) ||
    record.stopRequestId !== undefined
  )
    return;
  const { chatId, messageId, claim } = record;
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  if (!tab || tab.readOnly || byScopedCaller(tab, record, messageId)) return;
  const awaitsResume = ending.some((mutation) => {
    if (mutation.type !== 'tab.metadata_patched') return false;
    const turn = mutation.patch.interruptedTurns?.[messageId];
    return turn !== undefined && !turn.resumedBy && !turn.abandoned;
  });
  if (!awaitsResume) return;
  const runtime = state.runtimeByChatId[chatId];
  const current = runtime?.turn?.current;
  const startedAt =
    runtime?.activeTurn?.userMessageId === messageId
      ? runtime.activeTurn.startedAt
      : current?.id === claim?.turnRunId
        ? current?.startedAtMs
        : undefined;
  const entries = shutdownEntry(
    scope,
    tab,
    { userMessageId: messageId, startedAt },
    Date.now(),
  );
  if (entries.length > 0)
    await interruptedChats
      .record(entries)
      .catch((error: unknown) => onError?.(error, RECORD_FAILED));
}

function leftRunning(runtime: ChatRuntime): boolean {
  if (
    RUNNING_STATUSES.has(runtime.status) ||
    hasOpenPersistedChatTurn(runtime.turn) ||
    runtime.turn?.lastEnded?.pauses.some(
      (pause) => pause.endedAtMs === undefined,
    )
  )
    return true;
  return runtime.status === 'queued' && runtime.queuedMessageIds.length === 0;
}

export function takenRowOf(
  { takenRow, queueEntryId, chatId, messageId }: ChatTurnLaunchAttemptRecord,
  scope: ScopeKey,
): DaemonChatQueuedRow | undefined {
  if (!isDaemonChatQueuedRow(takenRow) || takenRow.id !== queueEntryId)
    return undefined;
  const { request } = takenRow;
  return request.chatId === chatId &&
    request.userMessageId === messageId &&
    sameChatStorage(request, scope)
    ? takenRow
    : undefined;
}

export function latestUserMessageId(
  messages: readonly { readonly role: string; readonly id: string }[],
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1)
    if (messages[index]?.role === 'user') return messages[index]?.id;
  return undefined;
}

export function latestMessageTurnId(
  messages: ChatTab['messages'],
): string | undefined {
  const id = latestUserMessageId(messages);
  const blocks = messages.find((message) => message.id === id)?.blocks ?? [];
  for (const block of blocks)
    if (block.type === 'text' && block.steering?.startsTurn === false)
      return block.steering.rootUserMessageId;
  return id;
}

export function latestRootMessageId(
  messages: ChatTab['messages'],
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message && isRootUserTurnBoundary(message)) return message.id;
  }
  return undefined;
}

export function recordsOf(
  view: ChatTurnLaunchAttemptsView | undefined,
): readonly ChatTurnLaunchAttemptRecord[] {
  try {
    return view?.toLedger().records ?? [];
  } catch (error) {
    if (error instanceof ChatTurnLaunchAttemptsUnreadableError) return [];
    throw error;
  }
}

function isUnreadable(view: ChatTurnLaunchAttemptsView | undefined): boolean {
  try {
    view?.toLedger();
    return false;
  } catch (error) {
    if (error instanceof ChatTurnLaunchAttemptsUnreadableError) return true;
    throw error;
  }
}

export function newestAttempt(
  records: readonly ChatTurnLaunchAttemptRecord[],
  chatId: string,
  messageId: string | undefined,
): ChatTurnLaunchAttemptRecord | undefined {
  return records
    .filter(
      (each) =>
        !each.wake && each.chatId === chatId && each.messageId === messageId,
    )
    .sort((a, b) => b.admissionGeneration - a.admissionGeneration)[0];
}

function newestRun(
  records: readonly ChatTurnLaunchAttemptRecord[],
  chatId: string,
  messageId: string | undefined,
): ChatTurnLaunchAttemptRecord | undefined {
  return records
    .filter(
      (each) =>
        each.chatId === chatId &&
        each.messageId === messageId &&
        each.claim !== undefined,
    )
    .sort((a, b) => b.admissionGeneration - a.admissionGeneration)[0];
}

function waitsInQueue(
  runtime: ChatRuntime | undefined,
  messageId: string,
): boolean {
  return (
    runtime?.queuedMessages?.some(
      ({ request }) => request.userMessageId === messageId,
    ) === true
  );
}

function returnsToQueue(
  runtime: ChatRuntime | undefined,
  scope: ScopeKey,
  record: ChatTurnLaunchAttemptRecord,
): boolean {
  return (
    runtime !== undefined &&
    record.state === 'claimed' &&
    record.claim?.consuming === false &&
    record.stopRequestId === undefined &&
    takenRowOf(record, scope) !== undefined
  );
}

export function chatsReturningToQueue(
  { tabsFile, runtimeByChatId }: ChatState,
  scope: ScopeKey,
  stored: unknown,
): string[] {
  const attempts = new ChatTurnLaunchAttemptsView(stored, 0);
  const chats = new Set(
    attempts
      .toLedger()
      .records.filter(
        (record) =>
          attempts.forMessage(record.chatId, record.messageId) === record &&
          returnsToQueue(runtimeByChatId[record.chatId], scope, record),
      )
      .map(({ chatId }) => chatId),
  );
  return tabsFile.tabs
    .filter(({ id, kind }) => kind !== 'file' && chats.has(id))
    .map(({ id }) => id);
}

function interruptedDrain(
  record: ChatTurnLaunchAttemptRecord | undefined,
  records: readonly ChatTurnLaunchAttemptRecord[],
): boolean {
  return !!record?.queueEntryId && isOpen(record) && !laterRun(record, records);
}

function laterRun(
  record: ChatTurnLaunchAttemptRecord,
  records: readonly ChatTurnLaunchAttemptRecord[],
): boolean {
  const revision = record.acceptedRevision ?? record.revision;
  return records.some(
    (other) =>
      other.chatId === record.chatId &&
      other.attemptRef !== record.attemptRef &&
      (other.state === 'accepted' ||
        (other.state === 'ended' &&
          (other.acceptedRevision !== undefined ||
            other.outcome !== 'interrupted'))) &&
      (other.acceptedRevision ?? other.revision) > revision,
  );
}

function decidedDrain(
  tab: ChatTab,
  attempts: ChatTurnLaunchAttemptsView | undefined,
  record: ChatTurnLaunchAttemptRecord,
): boolean {
  if (!attempts || !record.queueEntryId || !isOpen(record)) return false;
  const evidence = queuedEvidence(tab, attempts, record);
  return (
    evidence !== undefined && evidence !== 'accepted' && evidence !== 'prior'
  );
}

function preferredDrain(
  scope: ScopeKey,
  tab: ChatTab,
  runtime: ChatRuntime | undefined,
  records: readonly ChatTurnLaunchAttemptRecord[],
  attempts?: ChatTurnLaunchAttemptsView,
): ChatTurnLaunchAttemptRecord | undefined {
  return records
    .filter(
      (record) =>
        record.chatId === tab.id &&
        interruptedDrain(record, records) &&
        !decidedDrain(tab, attempts, record) &&
        newestAttempt(records, tab.id, record.messageId) === record &&
        !wasStopped(record) &&
        !waitsInQueue(runtime, record.messageId) &&
        !returnsToQueue(runtime, scope, record) &&
        !turnEnded(tab, runtime, records, record) &&
        tab.messages.some(({ id }) => id === record.messageId),
    )
    .sort(
      (a, b) =>
        Number(b.state === 'accepted') - Number(a.state === 'accepted') ||
        a.revision - b.revision,
    )[0];
}

function wasStopped(record: ChatTurnLaunchAttemptRecord | undefined): boolean {
  return (
    record?.stopRequestId !== undefined &&
    (isOpen(record) ||
      (record.state === 'ended' &&
        (record.outcome === 'cancelled' || record.outcome === 'failed')))
  );
}

function byScopedCaller(
  tab: ChatTab,
  record: ChatTurnLaunchAttemptRecord | undefined,
  messageId: string | undefined,
): boolean {
  return (
    record?.scoped === true ||
    (messageId !== undefined && sentByScopedCaller(tab.messages, messageId))
  );
}

function wasStoppedByRequest(
  record: ChatTurnLaunchAttemptRecord | undefined,
): boolean {
  return record?.state === 'stopped'
    ? record.stopRequestId !== undefined
    : wasStopped(record);
}

function terminalTurnRuns({ claudeTerminal }: ChatTab): boolean {
  return (
    claudeTerminal !== undefined &&
    TERMINAL_TURN_STATES.has(claudeTerminal.turnState)
  );
}

export function runningMessageId(
  runtime: ChatRuntime | undefined,
): string | undefined {
  return runtime && leftRunning(runtime)
    ? (runtime.activeTurn?.userMessageId ??
        runtime.turn?.current?.userMessageId)
    : undefined;
}

function isOpen({ state }: ChatTurnLaunchAttemptRecord): boolean {
  return state === 'claimed' || state === 'accepted';
}

function isHeldByMain(record: ChatTurnLaunchAttemptRecord): boolean {
  return isOpen(record) && record.claim?.host === 'electron_main';
}

function mayStillRun(
  records: readonly ChatTurnLaunchAttemptRecord[],
  chatId: string,
): boolean {
  return records.some(
    (record) =>
      record.chatId === chatId &&
      (isUnclaimedAnswerAttempt(record) ||
        (record.queueEntryId !== undefined &&
          isOpen(record) &&
          newestAttempt(records, chatId, record.messageId) === record)),
  );
}

function isUnclaimed(record: ChatTurnLaunchAttemptRecord): boolean {
  return record.state === 'admitted' && record.queueEntryId === undefined;
}

function neverStarted(
  tab: ChatTab,
  runtime: ChatRuntime | undefined,
  record: ChatTurnLaunchAttemptRecord,
): boolean {
  return (
    latestRootMessageId(tab.messages) === record.messageId &&
    showsNoStart(tab, runtime, record)
  );
}

function showsNoStart(
  tab: ChatTab,
  runtime: ChatRuntime | undefined,
  record: ChatTurnLaunchAttemptRecord,
): boolean {
  const prompt = tab.messages.find(({ id }) => id === record.messageId);
  return (
    (record.agentSend === undefined || isAgentTurnSend(record)) &&
    prompt?.autoResume === undefined &&
    prompt?.watcherFired === undefined &&
    (prompt?.agentSent === undefined ||
      isAgentTurnSend(record) ||
      isAgentsAnswer(record)) &&
    savedButUnstarted(tab, runtime, record)
  );
}

export function savedButUnstarted(
  tab: ChatTab,
  runtime: ChatRuntime | undefined,
  record: ChatTurnLaunchAttemptRecord,
): boolean {
  const { messageId } = record;
  return (
    isUnclaimed(record) &&
    tab.messages.some(({ id }) => id === messageId) &&
    tab.lastAcceptedUserMessageId !== messageId &&
    !waitsInQueue(runtime, messageId) &&
    tab.turnEnds?.[messageId] === undefined &&
    tab.unacceptedTurnEnds?.[messageId] === undefined
  );
}

function unsentAnswer(
  state: ChatState,
  tab: ChatTab,
  attempts: ChatTurnLaunchAttemptsView,
  record: ChatTurnLaunchAttemptRecord,
): ChatCoreMutation[] {
  const { messageId } = record;
  const runtime = state.runtimeByChatId[tab.id];
  if (
    !showsNoStart(tab, runtime, record) ||
    runtime?.activeTurn?.userMessageId === messageId ||
    runtime?.turn?.current?.userMessageId === messageId ||
    runtime?.turn?.current?.inputIds?.includes(messageId) ||
    runtime?.turn?.lastEnded?.userMessageId === messageId ||
    runtime?.turn?.lastEnded?.inputIds?.includes(messageId) ||
    runtime?.turn?.endedTurnInputs?.some(([, ids]) =>
      ids.includes(messageId),
    ) ||
    (runtime && leftRunning(runtime) && !runningMessageId(runtime)) ||
    tab.interruptedTurns?.[messageId] !== undefined
  )
    return [];
  return unclaimedAnswerMutations(state, attempts, record);
}

function withoutUnsentAnswers(
  state: ChatState,
  tab: ChatTab,
  attempts: ChatTurnLaunchAttemptsView | undefined,
): {
  readonly tab: ChatTab;
  readonly answers: readonly {
    readonly record: ChatTurnLaunchAttemptRecord;
    readonly rollback: ChatCoreMutation[];
  }[];
} {
  const answers = attempts
    ? recordsOf(attempts).flatMap((record) => {
        const rollback =
          record.chatId === tab.id
            ? unsentAnswer(state, tab, attempts, record)
            : [];
        return rollback.length > 0 ? [{ record, rollback }] : [];
      })
    : [];
  if (answers.length === 0) return { tab, answers };
  const unsent = new Set(answers.map(({ record }) => record.messageId));
  return {
    tab: { ...tab, messages: tab.messages.filter(({ id }) => !unsent.has(id)) },
    answers,
  };
}

function turnEnded(
  tab: ChatTab,
  runtime: ChatRuntime | undefined,
  records: readonly ChatTurnLaunchAttemptRecord[],
  {
    state,
    chatId,
    messageId,
    admissionGeneration,
  }: ChatTurnLaunchAttemptRecord,
): boolean {
  if (state !== 'accepted' || (runtime && leftRunning(runtime))) return false;
  if (
    runtime?.status === 'cancelled' &&
    records.some(
      (earlier) =>
        earlier.chatId === chatId &&
        earlier.messageId === messageId &&
        earlier.admissionGeneration < admissionGeneration,
    )
  )
    return false;
  return (
    tab.lastAcceptedUserMessageId === messageId ||
    tab.turnEnds?.[messageId] !== undefined
  );
}

const RUN_OUTCOMES: readonly ChatTurnRunOutcome[] = [
  'completed',
  'failed',
  'cancelled',
  'interrupted',
];

function recordedOutcome(
  tab: ChatTab,
  runtime: ChatRuntime | undefined,
  records: readonly ChatTurnLaunchAttemptRecord[],
  record: ChatTurnLaunchAttemptRecord,
): ChatTurnRunOutcome {
  const stopped = wasStopped(record) || byScopedCaller(tab, record, undefined);
  if (!turnEnded(tab, runtime, records, record))
    return stopped ? 'cancelled' : 'interrupted';
  return (
    tab.turnEnds?.[record.messageId]?.outcome ??
    RUN_OUTCOMES.find((outcome) => outcome === runtime?.status) ??
    (stopped ? 'cancelled' : 'completed')
  );
}

export function daemonWritesChats(
  ownership: readonly StorageOwnershipRow[],
): boolean {
  return CHAT_NAMESPACES.every(
    (namespace) => evaluateStorageWrite(namespace, 'daemon', ownership).allowed,
  );
}

function scopeKeyOf(scope: ScopeKey): string {
  return JSON.stringify([scope.projectId, scope.worktreeId]);
}

function cycleKey(state: ChatState, parts: readonly string[]): string {
  return `${state.tabsFile.revision ?? 0}:${createHash('sha256')
    .update(JSON.stringify([...parts].sort()))
    .digest('hex')
    .slice(0, 16)}`;
}

const quitPublications = new WeakMap<
  ChatStateV2Repository,
  Map<string, () => Promise<void>>
>();

export async function retractQuitRecord(
  repository: ChatStateV2Repository,
  attemptRef: string,
): Promise<void> {
  const pending = quitPublications.get(repository);
  const retract = pending?.get(attemptRef);
  if (!retract) return;
  await retract();
  pending?.delete(attemptRef);
}

export function createDaemonInterruptedChatRecorder(options: {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly interruptedChats?: DaemonInterruptedChats;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
}): InterruptedChatRecorder {
  return {
    record: async (turns: readonly InterruptedChatTurn[]): Promise<void> => {
      const repository = options.getRepository();
      if (!repository || !daemonWritesChats(options.ownership))
        throw new CanopyOperationError({
          kind: 'unavailable',
          message:
            'The daemon does not write chat storage, so the interrupted chats were not recorded.',
          retry: { kind: 'never' },
        });
      const byScope = new Map<
        string,
        { scope: ScopeKey; turns: InterruptedChatTurn[] }
      >();
      for (const turn of turns) {
        const scope = {
          projectId: turn.scope.workspaceId,
          worktreeId: turn.scope.worktreeId,
        };
        const entry = byScope.get(scopeKeyOf(scope)) ?? { scope, turns: [] };
        entry.turns.push(turn);
        byScope.set(scopeKeyOf(scope), entry);
      }
      const failures: unknown[] = [];
      for (const { scope, turns: scoped } of byScope.values())
        try {
          const attempts = new ChatTurnLaunchAttemptsView(
            await repository.getTurnLaunchAttempts(scope),
            0,
          );
          for (const chatId of new Set(scoped.map((turn) => turn.scope.chatId)))
            await recordChat(
              repository,
              scope,
              chatId,
              scoped
                .filter((turn) => turn.scope.chatId === chatId)
                .map((turn) => turn.interruptedUserMessageId),
              attempts,
            ).catch((error: unknown) => failures.push(error));
        } catch (error) {
          failures.push(error);
        }
      if (failures.length > 0)
        throw Object.assign(
          new Error('Some interrupted chats were not recorded.'),
          { cause: failures[0] },
        );
    },
  };
  async function recordChat(
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    chatId: string,
    messageIds: readonly string[],
    attempts: ChatTurnLaunchAttemptsView,
  ): Promise<void> {
    const records = recordsOf(attempts);
    let published = (): void => undefined;
    const publication = new Promise<void>((resolve) => {
      published = resolve;
    });
    let entries: InterruptedUsageLimitEntry[] = [];
    try {
      await repository.transactWith(
        scope,
        (state, _revision, transaction) => {
          entries = [];
          const stored = state.tabsFile.tabs.find(({ id }) => id === chatId);
          if (!stored) return [];
          const view = transaction.turnLaunchAttempts;
          const { tab } = withoutUnsentAnswers(state, stored, view);
          const runtime = state.runtimeByChatId[chatId];
          const running = runningMessageId(runtime);
          const latest = latestRootMessageId(tab.messages);
          const current = view?.toLedger().records ?? [];
          const cutOff: string[] = [];
          for (const messageId of new Set(messageIds)) {
            const seen = newestAttempt(records, chatId, messageId);
            const record = newestAttempt(current, chatId, messageId);
            if (
              (messageId !== running &&
                messageId !== latest &&
                (running !== undefined ||
                  !interruptedDrain(record, current))) ||
              seen?.attemptRef !== record?.attemptRef ||
              seen?.admissionGeneration !== record?.admissionGeneration ||
              seen?.claim?.turnRunId !== record?.claim?.turnRunId ||
              wasStopped(record) ||
              byScopedCaller(tab, record, messageId)
            )
              continue;
            const savedEnd =
              record &&
              (savedWorkerEnd(record) ??
                (record.queueEntryId !== undefined
                  ? tab.turnEnds?.[messageId]?.outcome
                  : undefined));
            if (savedEnd !== undefined && savedEnd !== 'failed') continue;
            if (!record || record.state === 'claimed') {
              if (
                waitsInQueue(runtime, messageId) ||
                (record && returnsToQueue(runtime, scope, record)) ||
                !tab.messages.some(({ id }) => id === messageId)
              )
                continue;
              if (record?.queueEntryId && record.claim?.consuming === true)
                view?.put({
                  ...record,
                  claim: { ...record.claim, quitRecorded: true },
                });
            } else if (record.state === 'ended') {
              if (record.outcome === 'completed') continue;
            } else if (
              record.state === 'accepted'
                ? !record.queueEntryId &&
                  turnEnded(tab, runtime, current, record)
                : !neverStarted(tab, runtime, record)
            )
              continue;
            cutOff.push(messageId);
          }
          if (!cutOff.length) return [];
          const preferred =
            running ?? preferredDrain(scope, tab, runtime, current)?.messageId;
          const userMessageId =
            preferred !== undefined && cutOff.includes(preferred)
              ? preferred
              : latest !== undefined && cutOff.includes(latest)
                ? latest
                : cutOff[0];
          entries = shutdownEntry(
            scope,
            tab,
            {
              userMessageId,
              ...(runtime?.activeTurn &&
                runtime.activeTurn.userMessageId === userMessageId && {
                  startedAt: runtime.activeTurn.startedAt,
                }),
            },
            (options.now ?? Date.now)(),
          );
          const owner = newestAttempt(current, chatId, userMessageId);
          const home = options.interruptedChats;
          if (entries.length && owner && !owner.claim?.host && home?.retract) {
            const pending =
              quitPublications.get(repository) ??
              new Map<string, () => Promise<void>>();
            quitPublications.set(repository, pending);
            pending.set(owner.attemptRef, async () => {
              await publication;
              await home.retract?.({ ...scope, chatId }, owner.messageId);
            });
          }
          let interruptedTurns = tab.interruptedTurns;
          for (const messageId of cutOff) {
            interruptedTurns = withInterruptedTurn(interruptedTurns, messageId);
            const marked = newestAttempt(current, chatId, messageId);
            if (marked?.claim?.markedBefore) {
              const { markedBefore: _before, ...claim } = marked.claim;
              void _before;
              view?.put({ ...marked, claim });
            }
          }
          return [
            {
              type: 'tab.metadata_patched',
              tabId: chatId,
              patch: { interruptedTurns },
            },
          ];
        },
        {
          source: MUTATION_SOURCE,
          chatIds: [chatId],
          mutationId: `daemon-quit-record:${scope.projectId}:${scope.worktreeId}:${randomUUID()}`,
        },
      );
      if (entries.length)
        await options.interruptedChats
          ?.record(entries)
          .catch((error: unknown) => options.onError?.(error, RECORD_FAILED));
    } finally {
      published();
    }
  }
}

const RECORD_FAILED = 'chat-host:interrupted-turn:record';

export async function recoverMainHostedChats(
  turns: Pick<DaemonChatMainHosted, 'recover'>,
  repository: Parameters<DaemonChatMainHosted['recover']>[0],
  scope: ScopeKey,
  {
    isOwnAttempt,
    only,
    giveUp,
    onError,
    onUnsettled,
  }: Required<
    Pick<
      SettleInterruptedChatsOptions,
      'isOwnAttempt' | 'onError' | 'onUnsettled'
    >
  > &
    Pick<SettleInterruptedChatsOptions, 'giveUp' | 'only'>,
): Promise<void> {
  await turns.recover(repository, scope, {
    isOwnAttempt,
    ...(only && { only }),
    ...(giveUp && { giveUp }),
    onUnsettled: (chatId, error, undecided) => {
      onError(error, `chat-host:interrupted-turn:main-unsettled:${chatId}`);
      onUnsettled(chatId, { fenced: true, undecided });
    },
  });
}

export interface SettleInterruptedChatsOptions {
  readonly isLive?: (chatId: string) => boolean;
  readonly isOwnAttempt?: (attemptRef: string) => boolean;
  readonly isHandingOff?: (attemptRef: string) => boolean;
  readonly isLiveTerminal?: (sessionKey: string) => boolean;
  readonly interruptedChats?: DaemonInterruptedChats;
  readonly onError?: (error: unknown, context: string) => void;
  readonly mainMayHost?: boolean;
  readonly only?: ReadonlySet<string>;
  readonly giveUp?: ReadonlySet<string>;
  readonly onUnsettled?: (chatId: string, left: UnsettledChat) => void;
}

function ownsChat(
  options: SettleInterruptedChatsOptions,
  records: readonly ChatTurnLaunchAttemptRecord[],
  chatId: string,
): boolean {
  return (
    options.isLive?.(chatId) === true ||
    records.some(
      (record) =>
        record.chatId === chatId &&
        (isHeldByMain(record) ||
          ((isOpen(record) || isUnclaimed(record)) &&
            options.isOwnAttempt?.(record.attemptRef) === true)),
    )
  );
}

function ownsReportedChat(
  options: SettleInterruptedChatsOptions,
  records: readonly ChatTurnLaunchAttemptRecord[],
  tab: ChatTab,
): boolean {
  const latest = latestRootMessageId(tab.messages);
  return ownsChat(
    options,
    records.filter(
      ({ attemptRef, messageId }) =>
        messageId === latest || options.isHandingOff?.(attemptRef) !== false,
    ),
    tab.id,
  );
}

export async function reconcileDaemonChatScope(
  repository: Pick<
    ChatStateV2Repository,
    'getState' | 'getTurnLaunchAttempts' | 'transactWith'
  >,
  scope: ScopeKey,
  now: number,
  options: SettleInterruptedChatsOptions = {},
): Promise<number> {
  if (scope.projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID) return 0;
  const index: ChatState = await repository.getState(
    scope,
    { chatIds: [] },
    { initializeIfMissing: false },
  );
  const view = new ChatTurnLaunchAttemptsView(
    await repository.getTurnLaunchAttempts(scope, {
      initializeIfMissing: false,
    }),
    0,
  );
  const records = recordsOf(view);
  if (!options.only && records.some(wasStoppedByRequest))
    await options.interruptedChats
      ?.retractStopped?.(scope, (chatId, messageId) =>
        wasStoppedByRequest(newestAttempt(records, chatId, messageId)),
      )
      .catch((error: unknown) => options.onError?.(error, RECORD_FAILED));
  if (!options.only)
    await endRunsWithoutChat(repository, scope, index, records, options).catch(
      (error: unknown) =>
        options.onError?.(error, 'chat-host:interrupted-turn:closed-chat'),
    );
  let settled = 0;
  for (const tab of index.tabsFile.tabs) {
    if (tab.kind === 'file' || tab.readOnly) continue;
    if (options.only && !options.only.has(tab.id)) continue;
    if (lostAgentStarts(scope, tab.id, records, options).length > 0)
      try {
        await endLostAgentStarts(repository, scope, tab.id, now, options);
        settled += 1;
      } catch (error) {
        options.onError?.(error, `chat-host:lost-agent-start:${tab.id}`);
        options.onUnsettled?.(tab.id, { fenced: false, undecided: true });
      }
    const runtime = index.runtimeByChatId[tab.id];
    if (
      !(runtime && leftRunning(runtime)) &&
      !records.some(
        (record) =>
          record.chatId === tab.id &&
          (isOpen(record) ||
            (isUnclaimed(record) &&
              (record.agentSend === undefined || isAgentTurnSend(record)))),
      )
    )
      continue;
    if (ownsChat(options, records, tab.id)) continue;
    const report = (error: unknown): void =>
      options.onError?.(
        error,
        `chat-host:interrupted-turn:chat-unsettled:${tab.id}`,
      );
    if (terminalTurnRuns(tab)) {
      options.onError?.(
        new Error('A terminal may still run this chat turn.'),
        'chat-host:interrupted-turn:owner-unknown',
      );
      const waiting = records.some(
        (record) =>
          record.chatId === tab.id && isUnclaimedAnswerAttempt(record),
      );
      if (!waiting) continue;
      const found: Pick<SettlePass, 'undecided'> = { undecided: true };
      let unspent = false;
      try {
        await takeBackUnsentAnswers(repository, scope, tab.id, options, found);
      } catch (error) {
        unspent = true;
        report(error);
      }
      if (unspent && found.undecided && options.giveUp?.has(tab.id))
        try {
          await spendAnswersWithoutHistory(repository, scope, tab.id, options);
          unspent = false;
        } catch (error) {
          report(error);
        }
      if (unspent)
        options.onUnsettled?.(tab.id, {
          fenced: true,
          undecided: found.undecided,
        });
      continue;
    }
    const pass: SettlePass = {
      settled: false,
      undecided: true,
      fenced: mayStillRun(records, tab.id),
    };
    let left = false;
    try {
      left = !(await settleChat(
        repository,
        scope,
        tab.id,
        now,
        index,
        options,
        pass,
      ));
    } catch (error) {
      left = true;
      report(error);
    }
    if (left && pass.undecided && pass.fenced && options.giveUp?.has(tab.id))
      try {
        await endWithoutHistory(repository, scope, tab.id, now, options);
        left = false;
        pass.settled = true;
      } catch (error) {
        report(error);
      }
    if (left)
      options.onUnsettled?.(tab.id, {
        fenced: pass.fenced,
        undecided: pass.undecided,
      });
    else if (pass.settled) settled += 1;
  }
  for (const record of records) {
    const { chatId, messageId } = record;
    if (
      !record.claim?.markedBefore ||
      (options.only && !options.only.has(chatId)) ||
      view.forMessage(chatId, messageId) !== record ||
      ownsChat(options, records, chatId)
    )
      continue;
    try {
      await retireReplacedOffer(
        repository,
        scope,
        chatId,
        messageId,
        options.interruptedChats,
      );
    } catch (error) {
      options.onError?.(error, 'chat-host:replaced-offer');
    }
  }
  return settled;
}

export async function retireReplacedOffer(
  repository: Pick<ChatStateV2Repository, 'transactWith'>,
  scope: ScopeKey,
  chatId: string,
  messageId: string,
  home: DaemonInterruptedChats | undefined,
): Promise<void> {
  let unmarked = false;
  const settle = (): ReturnType<ChatStateV2Repository['transactWith']> =>
    repository.transactWith(
      scope,
      async (state, _revision, { turnLaunchAttempts: view }) => {
        unmarked = false;
        const record = view?.forMessage(chatId, messageId);
        if (
          !view ||
          !record?.claim?.markedBefore ||
          record.transcriptIncomplete ||
          (record.state === 'ended'
            ? record.outcome
            : savedWorkerEnd(record)) !== 'completed' ||
          !turnCompleted(state, chatId, messageId) ||
          laterRunOf(view, record)
        )
          return [];
        const mark = replacedMarkMutations(state, record);
        if (mark.length > 0) unmarked = true;
        else if (await home?.hasRecord(chatId, messageId))
          await home?.retract?.({ ...scope, chatId }, messageId);
        return mark;
      },
      { source: 'automation', chatIds: [chatId] },
    );
  await settle();
  if (unmarked && home) await settle();
}

function lostAgentStarts(
  { projectId }: ScopeKey,
  chatId: string,
  records: readonly ChatTurnLaunchAttemptRecord[],
  options: Pick<SettleInterruptedChatsOptions, 'isOwnAttempt'>,
): readonly ChatTurnLaunchAttemptRecord[] {
  return records.filter(
    (record) =>
      record.chatId === chatId &&
      isUnclaimed(record) &&
      !isAgentsAnswer(record) &&
      projectAgentOf(projectId, record) !== undefined &&
      options.isOwnAttempt?.(record.attemptRef) !== true,
  );
}

async function endLostAgentStarts(
  repository: Pick<ChatStateV2Repository, 'transactWith'>,
  scope: ScopeKey,
  chatId: string,
  now: number,
  options: SettleInterruptedChatsOptions,
): Promise<void> {
  await repository.transactWith(
    scope,
    (state, _revision, { turnLaunchAttempts }) => {
      const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
      if (!turnLaunchAttempts || !tab || tab.kind === 'file') return [];
      const lost = lostAgentStarts(
        scope,
        chatId,
        recordsOf(turnLaunchAttempts),
        options,
      ).map((record) => ({
        ...record,
        state: 'rejected' as const,
        reason: 'host_unavailable' as const,
      }));
      for (const record of lost) turnLaunchAttempts.put(record);
      const unended = tab.messages.filter(
        ({ id }) =>
          lost.some(({ messageId }) => messageId === id) &&
          tab.lastAcceptedUserMessageId !== id &&
          tab.turnEnds?.[id] === undefined &&
          tab.unacceptedTurnEnds?.[id] === undefined,
      );
      const { mutations, runtime } = recordUnacceptedTurnEnds(
        tab,
        state.runtimeByChatId[chatId],
        unended.map(({ id, timestamp }) => ({
          userMessageId: id,
          startedAt: timestamp,
          outcome: 'failed' as const,
          reason: REMOTE_PROMPT_NOT_STARTED,
        })),
        now,
      );
      return [
        ...lost.flatMap((record) =>
          restoreTurnLatch(state, chatId, latchOfUnrunLaunch(record)),
        ),
        ...unended.map(({ id }) =>
          unsentPromptErrorRow(chatId, id, REMOTE_PROMPT_NOT_STARTED, now),
        ),
        ...(unended.length > 0 ? mutations : []),
        ...(unended.length > 0 && runtime
          ? [{ type: 'runtime.patched' as const, chatId, runtime }]
          : []),
      ];
    },
    { source: MUTATION_SOURCE, chatIds: [chatId], fullTranscript: true },
  );
}

async function endRunsWithoutChat(
  repository: Pick<ChatStateV2Repository, 'transactWith'>,
  scope: ScopeKey,
  index: ChatState,
  records: readonly ChatTurnLaunchAttemptRecord[],
  options: SettleInterruptedChatsOptions,
): Promise<void> {
  const leftIn = (
    { tabsFile }: ChatState,
    all: readonly ChatTurnLaunchAttemptRecord[],
  ): ChatTurnLaunchAttemptRecord[] =>
    all.filter(
      (record) =>
        record.state === 'accepted' &&
        !isHeldByMain(record) &&
        options.isLive?.(record.chatId) !== true &&
        options.isOwnAttempt?.(record.attemptRef) !== true &&
        !tabsFile.tabs.some(({ id }) => id === record.chatId),
    );
  if (leftIn(index, records).length === 0) return;
  await repository.transactWith(
    scope,
    (state, _revision, { turnLaunchAttempts }) => {
      for (const record of leftIn(state, recordsOf(turnLaunchAttempts)))
        turnLaunchAttempts?.put({
          ...record,
          state: 'ended',
          outcome:
            wasStopped(record) || record.scoped ? 'cancelled' : 'interrupted',
        });
      return [];
    },
    { source: MUTATION_SOURCE, chatIds: [] },
  );
}

interface SettlePass {
  settled: boolean;
  undecided: boolean;
  fenced: boolean;
}

interface CutOffTurn {
  readonly messageId?: string;
  readonly startedAt?: number;
  readonly interrupted?: readonly string[];
  readonly ended: readonly ChatTurnLaunchAttemptRecord[];
}

export function savedWorkerEnd(
  record: ChatTurnLaunchAttemptRecord,
): ChatTurnRunOutcome | undefined {
  const end = record.workerEnd;
  return end &&
    record.claim !== undefined &&
    record.claim.consuming !== false &&
    !record.claim.host &&
    end.attemptRef === record.attemptRef &&
    end.admissionGeneration === record.admissionGeneration &&
    end.turnRunId === record.claim.turnRunId
    ? end.outcome
    : undefined;
}

function cutOffMidRun(
  tab: Pick<ChatTab, 'reducedRootTerminalTurnIds'>,
  run: ChatTurnLaunchAttemptRecord | undefined,
): boolean {
  if (!run?.claim || run.claim.host !== undefined) return false;
  const end =
    savedWorkerEnd(run) ?? (run.state === 'ended' ? run.outcome : undefined);
  const providerFinished =
    tab.reducedRootTerminalTurnIds?.includes(run.claim.turnRunId) === true;
  return (
    end === 'interrupted' ||
    (isOpen(run) && end === undefined && !providerFinished)
  );
}

export function markedByQuit(
  tab: Pick<ChatTab, 'interruptedTurns'> | undefined,
  messageId: string,
  record: ChatTurnLaunchAttemptRecord | undefined,
): boolean {
  return (
    tab?.interruptedTurns?.[messageId] !== undefined &&
    (record?.claim?.markedBefore !== true || record.claim.host !== undefined) &&
    (record === undefined || savedWorkerEnd(record) !== 'interrupted')
  );
}

export function endUnsavedRun(
  state: ChatState,
  attempts: ChatTurnLaunchAttemptsView,
  run: {
    readonly chatId: string;
    readonly attemptRef: string;
    readonly admissionGeneration: number;
    readonly turnRunId: string;
    readonly transcriptIncomplete?: true;
    readonly sessionUnsaved?: ChatTurnLaunchAttemptRecord['sessionUnsaved'];
  },
  outcome: ChatTurnRunOutcome,
): ChatTurnRunOutcome | undefined {
  const record = attempts.find(run.attemptRef);
  if (
    record?.state !== 'claimed' ||
    record.chatId !== run.chatId ||
    record.admissionGeneration !== run.admissionGeneration ||
    record.claim?.turnRunId !== run.turnRunId ||
    record.claim.host !== undefined
  )
    return undefined;
  const { chatId, messageId } = record;
  const saved = savedWorkerEnd(record);
  const first =
    saved ??
    (turnCompleted(state, chatId, messageId) ? 'completed' : undefined);
  const stopped = !first && record.stopRequestId !== undefined;
  const end = first ?? (stopped ? 'cancelled' : outcome);
  const kept = {
    ...record,
    ...(run.transcriptIncomplete && { transcriptIncomplete: true as const }),
    ...(run.sessionUnsaved && { sessionUnsaved: run.sessionUnsaved }),
  };
  if (record.queueEntryId === undefined || stopped) {
    attempts.put({ ...kept, state: 'ended', outcome: end });
    return end;
  }
  const shown = emptiedTurn(state.runtimeByChatId[chatId], messageId, end)
    ? 'failed'
    : end;
  if (saved) attempts.put(kept);
  else
    attempts.put({
      ...kept,
      workerEnd: {
        attemptRef: record.attemptRef,
        admissionGeneration: record.admissionGeneration,
        turnRunId: run.turnRunId,
        outcome: shown,
      },
    });
  return shown;
}

function queuedEvidence(
  tab: ChatTab,
  attempts: ChatTurnLaunchAttemptsView,
  record: ChatTurnLaunchAttemptRecord,
): ChatTurnRunOutcome | 'accepted' | 'uncertain' | 'prior' | undefined {
  const exact = savedWorkerEnd(record);
  if (exact) return exact;
  const { chatId, messageId, admissionGeneration } = record;
  if (
    !record.queueEntryId ||
    record.claim?.host ||
    record.claim?.consuming !== true
  )
    return undefined;
  const end = tab.turnEnds?.[messageId];
  const accepted =
    record.state === 'accepted' || tab.lastAcceptedUserMessageId === messageId;
  if (record.workerEnd) return 'uncertain';
  if (!end && !accepted) return undefined;
  if (record.state === 'accepted' && !end) return 'accepted';
  if (tab.unacceptedTurnEnds?.[messageId] !== undefined) return 'uncertain';
  if (attempts.floor > 0 && end) return 'uncertain';
  const previous = attempts
    .toLedger()
    .records.some(
      (earlier) =>
        earlier.chatId === chatId &&
        earlier.messageId === messageId &&
        earlier.admissionGeneration < admissionGeneration &&
        !earlier.wake &&
        earlier.state !== 'parked' &&
        !earlier.withdrawnBeforeConsume &&
        earlier.claim?.consuming !== false &&
        (earlier.claim !== undefined || earlier.state === 'ended'),
    );
  if (previous) {
    return end &&
      attempts
        .toLedger()
        .records.some(
          (earlier) =>
            earlier.chatId === chatId &&
            earlier.messageId === messageId &&
            earlier.admissionGeneration < admissionGeneration &&
            earlier.state === 'ended' &&
            earlier.outcome === end.outcome,
        )
      ? 'prior'
      : 'uncertain';
  }
  if (!accepted) return 'uncertain';
  return end?.outcome ?? 'accepted';
}

function workerDecision(
  record: ChatTurnLaunchAttemptRecord,
  evidence: ChatTurnRunOutcome | 'uncertain' | 'prior',
): ChatTurnLaunchAttemptRecord {
  if (evidence !== 'uncertain' && evidence !== 'prior')
    return { ...record, state: 'ended', outcome: evidence };
  return record.state === 'accepted'
    ? { ...record, state: 'ended' }
    : { ...record, state: 'rejected', reason: 'delivery_unconfirmed' };
}

function findCutOffTurn(
  scope: ScopeKey,
  tab: ChatTab,
  runtime: ChatRuntime | undefined,
  records: readonly ChatTurnLaunchAttemptRecord[],
  onError: SettleInterruptedChatsOptions['onError'],
  attempts?: ChatTurnLaunchAttemptsView,
): CutOffTurn {
  const running = runningMessageId(runtime);
  const drain =
    running === undefined
      ? preferredDrain(scope, tab, runtime, records, attempts)
      : undefined;
  let messageId = running ?? drain?.messageId;
  let startedAt =
    drain && tab.messages.find(({ id }) => id === drain.messageId)?.timestamp;
  const interrupted: string[] = [];
  const ended: ChatTurnLaunchAttemptRecord[] = [];
  for (const record of records) {
    if (record.chatId !== tab.id) continue;
    const newest = newestAttempt(records, tab.id, record.messageId) === record;
    const prompt = tab.messages.find(({ id }) => id === record.messageId);
    if (
      drain &&
      newest &&
      record.messageId !== messageId &&
      prompt &&
      !laterRun(record, records) &&
      !savedWorkerEnd(record) &&
      !decidedDrain(tab, attempts, record) &&
      (showsNoStart(tab, runtime, record) ||
        (record.state === 'claimed' &&
          !wasStopped(record) &&
          !waitsInQueue(runtime, record.messageId) &&
          !returnsToQueue(runtime, scope, record)))
    ) {
      if (!byScopedCaller(tab, record, record.messageId))
        interrupted.push(record.messageId);
      ended.push({
        ...record,
        state: 'stopped',
        reason: 'stopped_before_handoff',
      });
      continue;
    }
    if (!isOpen(record)) {
      if (
        newest &&
        messageId === undefined &&
        neverStarted(tab, runtime, record)
      ) {
        messageId = record.messageId;
        startedAt = prompt?.timestamp;
      }
      continue;
    }
    const evidence =
      newest && attempts && (record.queueEntryId || savedWorkerEnd(record))
        ? queuedEvidence(tab, attempts, record)
        : undefined;
    if (evidence && evidence !== 'accepted' && record.messageId !== messageId) {
      if (
        record.state !== 'claimed' ||
        !waitsInQueue(runtime, record.messageId)
      )
        ended.push(workerDecision(record, evidence));
      continue;
    }
    if (newest && record.messageId === messageId) continue;
    if (newest && record.state === 'claimed') {
      if (returnsToQueue(runtime, scope, record)) continue;
      if (waitsInQueue(runtime, record.messageId)) {
        if (
          evidence !== 'accepted' &&
          !tab.interruptedTurns?.[record.messageId]
        )
          continue;
        if (
          messageId !== undefined ||
          !prompt ||
          latestRootMessageId(tab.messages) !== record.messageId
        )
          throw new Error(
            'The accepted queue head conflicts with another root turn.',
          );
        messageId = record.messageId;
        startedAt = prompt.timestamp;
        continue;
      }
    }
    const cutOff =
      newest &&
      prompt !== undefined &&
      (latestRootMessageId(tab.messages) === record.messageId ||
        interruptedDrain(record, records)) &&
      (!turnEnded(tab, runtime, records, record) ||
        (evidence === 'accepted' &&
          !wasStopped(record) &&
          !RUN_OUTCOMES.some((outcome) => outcome === runtime?.status)));
    if (cutOff && messageId === undefined) {
      messageId = record.messageId;
      startedAt = prompt.timestamp;
      continue;
    }
    if (cutOff)
      onError?.(
        new Error('A second turn of this chat was cut off too.'),
        'chat-host:interrupted-turn:second-attempt',
      );
    ended.push({
      ...record,
      state: 'ended',
      outcome: recordedOutcome(tab, runtime, records, record),
    });
  }
  return { messageId, startedAt, ended, interrupted };
}

function turnQuestions(
  { tabsFile }: ChatState,
  chatId: string,
): NonNullable<ChatState['tabsFile']['pendingQuestions']> {
  return (tabsFile.pendingQuestions ?? []).filter(
    (question) => question.chatId === chatId && question.delivery !== 'async',
  );
}

function savedEnds(
  state: ChatState,
  tab: ChatTab,
  ended: readonly ChatTurnLaunchAttemptRecord[],
  records: readonly ChatTurnLaunchAttemptRecord[],
  now: number,
): { readonly tab: ChatTab; readonly mutations: ChatCoreMutation[] } {
  let { turnEnds, unacceptedTurnEnds } = tab;
  for (const record of ended) {
    const newest = newestAttempt(records, tab.id, record.messageId);
    if (newest?.attemptRef !== record.attemptRef) continue;
    if (
      record.state === 'stopped' &&
      byScopedCaller(tab, record, record.messageId) &&
      turnEnds?.[record.messageId] === undefined &&
      unacceptedTurnEnds?.[record.messageId] === undefined
    )
      unacceptedTurnEnds = {
        ...unacceptedTurnEnds,
        [record.messageId]: 'cancelled',
      };
    if (
      record.state === 'ended' &&
      newest.state === 'accepted' &&
      turnEnds?.[record.messageId] === undefined
    )
      turnEnds = turnEndsAfter(
        state,
        { ...tab, turnEnds },
        record,
        state.runtimeByChatId[tab.id]?.lastActivityAt ?? now,
      );
  }
  if (
    turnEnds === tab.turnEnds &&
    unacceptedTurnEnds === tab.unacceptedTurnEnds
  )
    return { tab, mutations: [] };
  return {
    tab: { ...tab, turnEnds, unacceptedTurnEnds },
    mutations: [
      {
        type: 'tab.metadata_patched',
        tabId: tab.id,
        patch: {
          ...(turnEnds !== tab.turnEnds && { turnEnds: turnEnds ?? null }),
          ...(unacceptedTurnEnds !== tab.unacceptedTurnEnds && {
            unacceptedTurnEnds,
          }),
        },
      },
    ],
  };
}

function endedTurnCleanup(state: ChatState, tab: ChatTab): ChatCoreMutation[] {
  return [
    ...(tab.autoArchive === true
      ? [
          {
            type: 'tab.metadata_patched' as const,
            tabId: tab.id,
            patch: { autoArchive: null, autoArchiveTurnId: null },
          },
        ]
      : []),
    ...turnQuestions(state, tab.id).map(({ requestId }) => ({
      type: 'pending_question.removed' as const,
      chatId: tab.id,
      requestId,
    })),
  ];
}

export async function endCutOffTurn(options: {
  readonly scope: ScopeKey;
  readonly state: ChatState;
  readonly tab: ChatTab;
  readonly turn: Pick<CutOffTurn, 'messageId' | 'startedAt' | 'interrupted'>;
  readonly attempts: ChatTurnLaunchAttemptsView | undefined;
  readonly records: readonly ChatTurnLaunchAttemptRecord[];
  readonly terminalActive: boolean;
  readonly stopped?: boolean;
  readonly known?: ChatTurnRunOutcome;
  readonly settleMismatch?: boolean;
  readonly runIsGone?: boolean;
  readonly now: number;
  readonly settle: SettleInterruptedChatsOptions;
}): Promise<ChatCoreMutation[] | undefined> {
  const { scope, state, tab, attempts, now, settle } = options;
  const { messageId, startedAt } = options.turn;
  const chatId = tab.id;
  const runtime = state.runtimeByChatId[chatId];
  const record = newestAttempt(options.records, chatId, messageId);
  const run =
    startedAt === undefined
      ? (newestRun(options.records, chatId, messageId) ?? record)
      : record;
  const keepsEnd =
    run?.wake !== undefined &&
    messageId !== undefined &&
    tab.turnEnds?.[messageId] !== undefined;
  const stopped =
    options.stopped === true ||
    wasStopped(run) ||
    byScopedCaller(tab, record, messageId);
  const waits = (id: string): boolean => id !== record?.queueEntryId;
  const stored: ChatRuntime = {
    ...(runtime ?? { status: 'idle' as const }),
    queuedMessageIds: (runtime?.queuedMessageIds ?? []).filter(waits),
    ...(runtime?.queuedMessages && {
      queuedMessages: runtime.queuedMessages.filter(({ id }) => waits(id)),
    }),
    ...(messageId !== undefined &&
      startedAt !== undefined && {
        status: 'starting' as const,
        activeTurn: { userMessageId: messageId, startedAt },
      }),
  };
  const proven =
    options.known ??
    ((record?.state === 'ended'
      ? record.outcome
      : record && savedWorkerEnd(record)) === 'completed'
      ? 'completed'
      : undefined);
  if (
    proven &&
    record?.claim !== undefined &&
    record === run &&
    record.claim.host === undefined &&
    messageId !== undefined &&
    startedAt === undefined &&
    options.stopped !== true &&
    !options.terminalActive &&
    (options.known !== undefined || !markedByQuit(tab, messageId, record))
  ) {
    const mutations = endStoredTurn(
      {
        ...state,
        runtimeByChatId: { ...state.runtimeByChatId, [chatId]: stored },
      },
      chatId,
      messageId,
      proven,
      now,
      record.claim.turnRunId,
      {
        foundLate: options.known === undefined,
        rowsLost: record.transcriptIncomplete === true,
      },
    );
    if (mutations.length > 0) {
      if (isOpen(record)) attempts?.put(workerDecision(record, proven));
      return [...endedTurnCleanup(state, tab), ...mutations];
    }
  }
  if (
    attempts &&
    keepsEnd &&
    run?.state === 'ended' &&
    run.outcome === 'completed' &&
    startedAt === undefined &&
    !stopped &&
    !options.terminalActive
  ) {
    const mutations = endStoredWake(state, run, now, attempts);
    if (mutations.length > 0)
      return [...endedTurnCleanup(state, tab), ...mutations];
  }
  const prompt =
    record?.queueEntryId &&
    (record.state === 'claimed' ||
      (record.state === 'accepted' && startedAt !== undefined)) &&
    !wasStopped(record) &&
    !options.stopped &&
    latestRootMessageId(tab.messages) !== messageId
      ? tab.messages.find(
          (message) => message.id === messageId && message.role === 'user',
        )
      : undefined;
  const messages = prompt
    ? [...tab.messages.filter((message) => message !== prompt), prompt]
    : tab.messages;
  const wakeRunId = run?.wake && run.claim?.turnRunId;
  const timerId = wakeRunId && daemonTurnTimerId(wakeRunId);
  const wakeAt = timerId
    ? messages.findIndex(
        ({ id, blocks }) =>
          id === timerId &&
          blocks[0]?.type === 'turn_timer' &&
          blocks[0].turnId === wakeRunId,
      )
    : -1;
  let settlementMessages = messages;
  if (wakeAt >= 0) {
    const anchor = messages.find(({ id }) => id === messageId);
    let end = wakeAt + 1;
    while (
      end < messages.length &&
      !isRootUserTurnBoundary(messages[end]) &&
      !messages[end].blocks.some(({ type }) => type === 'turn_timer')
    )
      end += 1;
    settlementMessages = [
      ...(anchor ? [anchor] : []),
      ...messages.slice(wakeAt, end),
    ];
  }
  const wakeTimer = wakeAt >= 0 ? messages[wakeAt].blocks[0] : undefined;
  const openWakeRunId =
    wakeTimer?.type === 'turn_timer' && wakeTimer.completedAt === null
      ? wakeRunId
      : undefined;
  let interruptedTurns = tab.interruptedTurns;
  for (const id of options.turn.interrupted ?? [])
    interruptedTurns = withInterruptedTurn(interruptedTurns, id);
  const end = messageId === undefined ? undefined : tab.turnEnds?.[messageId];
  const stoppedAt =
    stopped &&
    record === run &&
    record?.state === 'ended' &&
    record.outcome === 'cancelled' &&
    startedAt === undefined &&
    end?.outcome === 'cancelled' &&
    end.endedAt >= (stored.activeTurn?.startedAt ?? 0)
      ? end.endedAt
      : undefined;
  const cutOff =
    options.runIsGone === true &&
    (end === undefined || keepsEnd) &&
    cutOffMidRun(tab, run);
  const settlement = await buildPersistedTurnSettlement(
    chatId,
    settlementMessages,
    stored,
    now,
    stored.queuedMessageIds,
    stopped && keepsEnd ? undefined : { ...tab, interruptedTurns },
    {
      pendingQuestion: turnQuestions(state, chatId).length > 0,
      terminalActive: options.terminalActive,
      stopped,
      ...(cutOff && { endsInAnswer: false }),
      ...(stoppedAt !== undefined && { stoppedAt }),
      hasShutdownRecord: async (userMessageId) =>
        markedByQuit(tab, userMessageId, record) ||
        (await settle.interruptedChats?.hasRecord(chatId, userMessageId)) ===
          true,
    },
  );
  if (settlement.mutations.length === 0) {
    settle.onError?.(
      new Error('The stored chat turn is inconsistent.'),
      'chat-host:interrupted-turn:mismatch',
    );
    return options.settleMismatch === true
      ? endMismatchedTurns({ ...options, stored })
      : undefined;
  }
  if (wakeAt >= 0 && settlement.outcome !== 'interrupted') {
    settlement.mutations = settlement.mutations.flatMap(
      (mutation): ChatCoreMutation[] => {
        if (mutation.type === 'tab.metadata_patched' && mutation.patch.turnEnds)
          return [];
        if (
          mutation.type !== 'message.upserted' ||
          mutation.message.id !== timerId
        )
          return [mutation];
        return [
          {
            ...mutation,
            message: {
              ...mutation.message,
              blocks: mutation.message.blocks.map((block) =>
                block.type === 'turn_timer'
                  ? { ...block, outcome: stopped ? 'cancelled' : 'completed' }
                  : block,
              ),
            },
          },
        ];
      },
    );
  }
  if (openWakeRunId && settlement.outcome === 'interrupted') {
    for (const mutation of settlement.mutations)
      if (mutation.type === 'tab.metadata_patched')
        interruptedTurns = mutation.patch.interruptedTurns ?? interruptedTurns;
    settlement.mutations.push({
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch: {
        interruptedTurns: withInterruptedWake(interruptedTurns, openWakeRunId),
      },
    });
  }
  if (record && isOpen(record))
    attempts?.put({ ...record, state: 'ended', outcome: settlement.outcome });
  else if (record && isUnclaimed(record))
    attempts?.put({
      ...record,
      state: 'stopped',
      reason: 'stopped_before_handoff',
    });
  if (settlement.outcome === 'interrupted' && !options.stopped) {
    const entries = shutdownEntry(
      scope,
      tab,
      {
        userMessageId: settlement.userMessageId,
        startedAt:
          stored.activeTurn?.startedAt ?? stored.turn?.current?.startedAtMs,
      },
      now,
    );
    if (entries.length > 0)
      await settle.interruptedChats
        ?.record(entries)
        .catch((error: unknown) => settle.onError?.(error, RECORD_FAILED));
  }
  return [
    ...(prompt
      ? [
          {
            type: 'messages.replaced' as const,
            chatId,
            messages,
            removedMessageIds: [],
          },
        ]
      : []),
    ...endedTurnCleanup(state, tab),
    ...settlement.mutations.map((mutation) =>
      settlement.outcome === 'cancelled' && mutation.type === 'runtime.patched'
        ? {
            ...mutation,
            runtime: {
              ...mutation.runtime,
              status: chatTurnEndStatus(
                mutation.runtime,
                settlement.userMessageId ?? '',
                settlement.outcome,
              ),
            },
          }
        : mutation,
    ),
    ...(settlement.outcome === 'interrupted' &&
    !keepsEnd &&
    settlement.userMessageId !== undefined &&
    tab.turnEnds?.[settlement.userMessageId] !== undefined
      ? [
          {
            type: 'tab.metadata_patched' as const,
            tabId: chatId,
            patch: {
              turnEnds:
                withoutTurnEnd(tab.turnEnds, settlement.userMessageId) ?? null,
            },
          },
        ]
      : []),
    ...restoreTurnLatch(
      state,
      chatId,
      prompt?.remoteInput === true ? prompt.id : latchOfUnrunLaunch(record),
    ),
  ];
}

function withUpserts(
  messages: ChatTab['messages'],
  mutations: readonly ChatCoreMutation[],
): ChatTab['messages'] {
  const result = [...messages];
  for (const mutation of mutations) {
    if (mutation.type !== 'message.upserted') continue;
    const at = result.findIndex(({ id }) => id === mutation.message.id);
    if (at >= 0) {
      result[at] = mutation.message;
      continue;
    }
    const after =
      mutation.afterMessageId === undefined
        ? -1
        : result.findIndex(({ id }) => id === mutation.afterMessageId);
    result.splice(after >= 0 ? after + 1 : result.length, 0, mutation.message);
  }
  return result;
}

async function endMismatchedTurns(options: {
  readonly scope: ScopeKey;
  readonly state: ChatState;
  readonly tab: ChatTab;
  readonly attempts: ChatTurnLaunchAttemptsView | undefined;
  readonly records: readonly ChatTurnLaunchAttemptRecord[];
  readonly stopped?: boolean;
  readonly now: number;
  readonly settle: SettleInterruptedChatsOptions;
  readonly stored: ChatRuntime;
}): Promise<ChatCoreMutation[] | undefined> {
  const { scope, state, tab, attempts, now, settle } = options;
  const chatId = tab.id;
  const runtime = state.runtimeByChatId[chatId];
  const stored: ChatRuntime = {
    ...options.stored,
    queuedMessageIds: runtime?.queuedMessageIds ?? [],
    ...(runtime?.queuedMessages && { queuedMessages: runtime.queuedMessages }),
  };
  const records = attempts ? recordsOf(attempts) : options.records;
  const active = stored.activeTurn;
  const current = stored.turn?.current;
  if (
    !active ||
    current?.userMessageId === undefined ||
    current.userMessageId === active.userMessageId
  )
    return undefined;
  type Turn = { readonly messageId: string; readonly startedAt: number };
  const ofRuntime: Turn = {
    messageId: active.userMessageId,
    startedAt: active.startedAt,
  };
  const ofReducer: Turn = {
    messageId: current.userMessageId,
    startedAt: current.startedAtMs,
  };
  const turns: readonly Turn[] = [ofRuntime, ofReducer];
  const endsHere = (record: ChatTurnLaunchAttemptRecord): boolean =>
    record.state !== 'claimed' &&
    turns.some(
      ({ messageId }) => newestAttempt(records, chatId, messageId) === record,
    ) &&
    !waitsInQueue(runtime, record.messageId);
  if (
    mayStillRun(
      records.filter((record) => !endsHere(record)),
      chatId,
    )
  )
    return undefined;
  const position = (id: string): number =>
    tab.messages.findIndex((message) => message.id === id);
  const runtimeLater =
    position(ofRuntime.messageId) - position(ofReducer.messageId) ||
    ofRuntime.startedAt - ofReducer.startedAt;
  const later = runtimeLater > 0 ? ofRuntime : ofReducer;
  const earlier = later === ofRuntime ? ofReducer : ofRuntime;
  const waits = ({ messageId }: Turn): boolean =>
    waitsInQueue(runtime, messageId);
  const resumed = waits(later) && !waits(earlier) ? earlier : later;
  const other = resumed === later ? earlier : later;
  const runOf = (messageId: string): ChatTurnLaunchAttemptRecord | undefined =>
    newestRun(records, chatId, messageId) ??
    newestAttempt(records, chatId, messageId);
  const recordedEnd = (
    messageId: string,
  ): ReturnType<typeof recordedTurnEnd> => {
    const run = runOf(messageId);
    const end = run?.wake
      ? undefined
      : recordedTurnEnd(tab.turnEnds, messageId);
    if (end !== undefined) return end;
    return run?.state === 'ended' &&
      (run.outcome === 'completed' || run.outcome === 'cancelled')
      ? run.outcome
      : undefined;
  };
  const stoppedTurn = (messageId: string): boolean =>
    options.stopped === true ||
    wasStopped(runOf(messageId)) ||
    recordedEnd(messageId) === 'cancelled';
  const facts = (messageId: string): PersistedTurnSettlementFacts => ({
    endsInAnswer: false,
    pendingQuestion: turnQuestions(state, chatId).length > 0,
    terminalActive: false,
    stopped: stoppedTurn(messageId),
    hasShutdownRecord: () => Promise.resolve(true),
  });
  const runtimeOf = (turn: Turn): ChatRuntime => ({
    ...stored,
    activeTurn: { userMessageId: turn.messageId, startedAt: turn.startedAt },
  });
  const endedAt = (turn: Turn): number =>
    persistedInterruptedSettlementTime(tab.messages, now, runtimeOf(turn));

  const main = runtimeOf(resumed);
  const settlement = await buildPersistedTurnSettlement(
    chatId,
    tab.messages,
    {
      ...main,
      turn: endPersistedChatTurnForRestart(stored.turn, endedAt(resumed)),
    },
    now,
    stored.queuedMessageIds,
    tab,
    facts(resumed.messageId),
  );
  if (settlement.mutations.length === 0) return undefined;
  const ended = recordedEnd(resumed.messageId);
  const noTurn = waits(resumed);
  const offersResume =
    settlement.outcome === 'interrupted' && ended === undefined && !noTurn;
  const withoutResume = (mutation: ChatCoreMutation): ChatCoreMutation[] => {
    if (offersResume || settlement.outcome !== 'interrupted') return [mutation];
    if (mutation.type === 'tab.metadata_patched') return [];
    if (mutation.type !== 'runtime.patched') return [mutation];
    const { error: _interrupted, ...settled } = mutation.runtime;
    void _interrupted;
    return [
      {
        ...mutation,
        runtime: {
          ...settled,
          status: ended ?? 'queued',
          ...(ended === 'failed' && stored.error && { error: stored.error }),
        },
      },
    ];
  };
  const otherRuntime = runtimeOf(other);
  delete otherRuntime.turn;
  const rows = (
    await buildPersistedTurnSettlement(
      chatId,
      withUpserts(tab.messages, settlement.mutations),
      otherRuntime,
      now,
      stored.queuedMessageIds,
      tab,
      facts(other.messageId),
    )
  ).mutations.filter(({ type }) => type === 'message.upserted');

  let ends: Parameters<typeof withTurnEnd>[0] = tab.turnEnds;
  for (const turn of turns) {
    const outcome = stoppedTurn(turn.messageId)
      ? 'cancelled'
      : recordedEnd(turn.messageId);
    if (outcome && !waits(turn) && ends?.[turn.messageId] === undefined)
      ends = withTurnEnd(
        ends,
        turn.messageId,
        outcome,
        endedAt(turn),
        tab.trackedPlanImplementation?.userMessageId,
      );
  }
  const mutations: ChatCoreMutation[] = [
    ...settlement.mutations
      .filter(
        (mutation) =>
          !(
            mutation.type === 'tab.metadata_patched' &&
            mutation.patch.turnEnds !== undefined
          ),
      )
      .flatMap(withoutResume),
    ...(ends === tab.turnEnds
      ? []
      : [
          {
            type: 'tab.metadata_patched' as const,
            tabId: chatId,
            patch: { turnEnds: ends },
          },
        ]),
  ];

  for (const turn of turns) {
    const record = newestAttempt(records, chatId, turn.messageId);
    if (record && isOpen(record))
      attempts?.put({
        ...record,
        state: 'ended',
        outcome: stoppedTurn(turn.messageId)
          ? 'cancelled'
          : (recordedEnd(turn.messageId) ?? 'interrupted'),
      });
    else if (record && isUnclaimed(record))
      attempts?.put({
        ...record,
        state: 'stopped',
        reason: 'stopped_before_handoff',
      });
  }
  if (offersResume) {
    const entries = shutdownEntry(
      scope,
      tab,
      { userMessageId: resumed.messageId, startedAt: resumed.startedAt },
      now,
    );
    if (entries.length > 0) {
      await settle.interruptedChats
        ?.retract?.({ ...scope, chatId }, other.messageId)
        .catch((error: unknown) => settle.onError?.(error, RECORD_FAILED));
      await settle.interruptedChats
        ?.record(entries)
        .catch((error: unknown) => settle.onError?.(error, RECORD_FAILED));
    }
  }
  return [...endedTurnCleanup(state, tab), ...mutations, ...rows];
}

export async function recoverSpentTurn(
  scope: ScopeKey,
  state: ChatState,
  attempts: ChatTurnLaunchAttemptsView,
  record: ChatTurnLaunchAttemptRecord,
  source: 'restart' | 'worker-end',
  now: number,
): Promise<ChatCoreMutation[] | undefined> {
  const { chatId, messageId, queueEntryId } = record;
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  const runtime = state.runtimeByChatId[chatId];
  const records = attempts.toLedger().records;
  const evidence = tab && queuedEvidence(tab, attempts, record);
  const running = runningMessageId(runtime);
  if (evidence && evidence !== 'accepted' && running !== messageId) {
    const unknown = evidence === 'uncertain' || evidence === 'prior';
    attempts.put(workerDecision(record, evidence));
    if (!runtime?.queuedMessages?.some(({ id }) => id === queueEntryId))
      return [];
    const queuedMessageIds = runtime.queuedMessageIds.filter(
      (id) => id !== queueEntryId,
    );
    return [
      {
        type: 'runtime.patched',
        chatId,
        runtime: {
          ...runtime,
          status:
            runtime.status === 'queued' && !queuedMessageIds.length
              ? unknown
                ? 'idle'
                : evidence === 'completed' && record.transcriptIncomplete
                  ? 'failed'
                  : evidence
              : runtime.status,
          queuedMessageIds,
          queuedMessages: runtime.queuedMessages.filter(
            ({ id }) => id !== queueEntryId,
          ),
        },
      },
    ];
  }
  if (!evidence && running !== messageId) return undefined;
  if (
    source === 'worker-end' &&
    tab &&
    !runtime?.turn?.current &&
    (running === messageId ||
      (running === undefined &&
        latestRootMessageId(tab.messages) === messageId &&
        (!runtime?.activeTurn ||
          runtime.activeTurn.userMessageId === messageId))) &&
    !terminalTurnRuns(tab)
  ) {
    const mutations = await endCutOffTurn({
      scope,
      state,
      tab,
      attempts,
      records,
      now,
      turn: {
        messageId,
        ...(!running && {
          startedAt:
            tab.messages.find((m) => m.id === messageId)?.timestamp ?? now,
        }),
      },
      terminalActive: false,
      known: savedWorkerEnd(record),
      settle: {},
    });
    if (mutations) return mutations;
  }
  throw new Error('The queued turn still needs interruption settlement.');
}

async function endWithoutHistory(
  repository: Pick<ChatStateV2Repository, 'transactWith'>,
  scope: ScopeKey,
  chatId: string,
  now: number,
  options: SettleInterruptedChatsOptions,
): Promise<void> {
  await repository.transactWith(
    scope,
    async (state, _revision, transaction) => {
      const stored = state.tabsFile.tabs.find(({ id }) => id === chatId);
      const attempts = transaction.turnLaunchAttempts;
      const records = recordsOf(attempts);
      if (!stored || !attempts || ownsChat(options, records, chatId)) return [];
      const tab: ChatTab = { ...stored, messages: [] };
      const runtime = state.runtimeByChatId[chatId];
      const running = runningMessageId(runtime);
      const spent = new Set<string>();
      const cutOff: ChatTurnLaunchAttemptRecord[] = [];
      for (const record of records) {
        if (record.chatId !== chatId) continue;
        const { messageId, queueEntryId } = record;
        if (isUnclaimedAnswerAttempt(record)) {
          attempts.put(workerDecision(record, 'uncertain'));
          cutOff.push(record);
          continue;
        }
        if (!isOpen(record) || returnsToQueue(runtime, scope, record)) continue;
        const newest = newestAttempt(records, chatId, messageId) === record;
        const evidence =
          newest && queueEntryId
            ? queuedEvidence(tab, attempts, record)
            : undefined;
        if (
          queueEntryId &&
          !evidence &&
          messageId !== running &&
          !tab.interruptedTurns?.[messageId] &&
          waitsInQueue(runtime, messageId)
        )
          continue;
        if (queueEntryId) spent.add(queueEntryId);
        if (wasStopped(record) || byScopedCaller(tab, record, messageId))
          attempts.put({ ...record, state: 'ended', outcome: 'cancelled' });
        else if (evidence && evidence !== 'accepted')
          attempts.put(workerDecision(record, evidence));
        else {
          const outcome = queueEntryId
            ? 'interrupted'
            : recordedOutcome(tab, runtime, records, record);
          attempts.put(
            evidence || !queueEntryId
              ? { ...record, state: 'ended', outcome }
              : workerDecision(record, 'uncertain'),
          );
          if (newest && outcome === 'interrupted') cutOff.push(record);
        }
      }
      const queuedMessageIds = (runtime?.queuedMessageIds ?? []).filter(
        (id) => !spent.has(id),
      );
      const kept: ChatRuntime = {
        ...(runtime ?? { status: 'idle' as const }),
        queuedMessageIds,
        ...(runtime?.queuedMessages && {
          queuedMessages: runtime.queuedMessages.filter(
            ({ id }) => !spent.has(id),
          ),
        }),
      };
      const open = runtime !== undefined && leftRunning(runtime);
      const last = cutOff.sort(
        (a, b) => b.admissionGeneration - a.admissionGeneration,
      )[0];
      if (!open && !last && !runtime) return [];
      if (!open && !last)
        return [
          {
            type: 'runtime.patched',
            chatId,
            runtime: {
              ...kept,
              status:
                kept.status === 'queued' && !queuedMessageIds.length
                  ? 'idle'
                  : kept.status,
            },
          },
        ];
      let interruptedTurns = tab.interruptedTurns;
      for (const { messageId } of cutOff)
        interruptedTurns = withInterruptedTurn(interruptedTurns, messageId);
      const other = kept.turn?.current?.userMessageId;
      if (other !== undefined && other !== running)
        interruptedTurns = withInterruptedTurn(interruptedTurns, other);
      const named: ChatRuntime =
        running !== undefined && kept.turn?.current
          ? {
              ...kept,
              turn: {
                ...kept.turn,
                current: { ...kept.turn.current, userMessageId: running },
              },
            }
          : kept;
      const mutations = await endCutOffTurn({
        scope,
        state: { ...state, runtimeByChatId: { [chatId]: named } },
        tab: { ...tab, ...(interruptedTurns && { interruptedTurns }) },
        turn: open
          ? { messageId: running }
          : { messageId: last?.messageId, startedAt: now },
        attempts,
        records: attempts.toLedger().records,
        terminalActive: false,
        now,
        settle: options,
      });
      if (!mutations) throw new Error('The chat turn could not be ended.');
      return [
        ...(interruptedTurns
          ? [
              {
                type: 'tab.metadata_patched' as const,
                tabId: chatId,
                patch: { interruptedTurns },
              },
            ]
          : []),
        ...mutations,
      ];
    },
    { source: MUTATION_SOURCE, chatIds: [] },
  );
}

async function takeBackUnsentAnswers(
  repository: Pick<ChatStateV2Repository, 'transactWith'>,
  scope: ScopeKey,
  chatId: string,
  options: SettleInterruptedChatsOptions,
  found: Pick<SettlePass, 'undecided'>,
): Promise<void> {
  await repository.transactWith(
    scope,
    (state, _revision, transaction) => {
      const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
      const attempts = transaction.turnLaunchAttempts;
      const taken =
        !tab || ownsChat(options, recordsOf(attempts), chatId)
          ? []
          : spendUnsentAnswers(
              attempts,
              withoutUnsentAnswers(state, tab, attempts).answers,
            );
      found.undecided = false;
      return taken;
    },
    { source: MUTATION_SOURCE, chatIds: [chatId], fullTranscript: true },
  );
}

async function spendAnswersWithoutHistory(
  repository: Pick<ChatStateV2Repository, 'transactWith'>,
  scope: ScopeKey,
  chatId: string,
  options: SettleInterruptedChatsOptions,
): Promise<void> {
  await repository.transactWith(
    scope,
    (state, _revision, transaction) => {
      const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
      const attempts = transaction.turnLaunchAttempts;
      const records = recordsOf(attempts);
      if (!tab || ownsChat(options, records, chatId)) return [];
      let interruptedTurns = tab.interruptedTurns;
      for (const record of records) {
        if (record.chatId !== chatId || !isUnclaimedAnswerAttempt(record))
          continue;
        attempts?.put(workerDecision(record, 'uncertain'));
        interruptedTurns = withInterruptedTurn(
          interruptedTurns,
          record.messageId,
        );
      }
      return interruptedTurns === tab.interruptedTurns
        ? []
        : [
            {
              type: 'tab.metadata_patched',
              tabId: chatId,
              patch: { interruptedTurns },
            },
          ];
    },
    { source: MUTATION_SOURCE, chatIds: [] },
  );
}

function spendUnsentAnswers(
  attempts: ChatTurnLaunchAttemptsView | undefined,
  answers: ReturnType<typeof withoutUnsentAnswers>['answers'],
): ChatCoreMutation[] {
  for (const { record } of answers)
    attempts?.put({ ...record, state: 'rejected', reason: 'receipt_spent' });
  return answers.flatMap(({ rollback }) => rollback);
}

function unknownPromptMutations(
  state: ChatState,
  scope: ScopeKey,
  tab: ChatTab,
  records: readonly ChatTurnLaunchAttemptRecord[],
  now: number,
): { readonly rowIds: string[]; readonly mutations: ChatCoreMutation[] } {
  const rowIds: string[] = [];
  const prompts = records.flatMap((record) => {
    const prompt = queuedPromptMutations(state, scope, record, 'fail').flatMap(
      (mutation) => (mutation.type === 'message.upserted' ? [mutation] : []),
    );
    if (prompt.length && record.queueEntryId) rowIds.push(record.queueEntryId);
    return prompt;
  });
  if (!prompts.length) return { rowIds, mutations: [] };
  const messages = prompts.map(({ message }) => message);
  return {
    rowIds,
    mutations: [
      ...prompts,
      ...recordUnacceptedTurnEnds(
        { ...tab, messages: [...tab.messages, ...messages] },
        undefined,
        messages.map(({ id, timestamp }) => ({
          userMessageId: id,
          startedAt: timestamp,
          outcome: 'failed' as const,
          reason: UNCONFIRMED_INPUT_REASON,
        })),
        now,
      ).mutations,
      ...messages.map(({ id }) =>
        unsentPromptErrorRow(tab.id, id, UNCONFIRMED_INPUT_REASON, now),
      ),
    ],
  };
}

function endedRowMutations(
  left: ChatCoreMutation[],
  {
    state,
    scope,
    stored,
    tab,
    now,
  }: {
    readonly state: ChatState;
    readonly scope: ScopeKey;
    readonly stored: ChatTab;
    readonly tab: ChatTab;
    readonly now: number;
  },
  ended: readonly ChatTurnLaunchAttemptRecord[],
  isRemoved: (messageId: string) => boolean,
): ChatCoreMutation[] {
  const chatId = tab.id;
  let runtime = state.runtimeByChatId[chatId];
  let { turnEnds } = tab;
  for (const mutation of left)
    if (mutation.type === 'runtime.patched' && mutation.chatId === chatId)
      runtime = mutation.runtime;
    else if (
      mutation.type === 'tab.metadata_patched' &&
      mutation.tabId === chatId &&
      mutation.patch.turnEnds
    )
      turnEnds = mutation.patch.turnEnds;
  const inChat = (messageId: string): boolean =>
    stored.messages.some(({ id }) => id === messageId) ||
    stored.turnEnds?.[messageId] !== undefined ||
    stored.lastAcceptedUserMessageId === messageId ||
    isRemoved(messageId);
  const spent = new Set(
    ended.flatMap((each) =>
      each.queueEntryId && each.state === 'ended' && inChat(each.messageId)
        ? [each.queueEntryId]
        : [],
    ),
  );
  const kept = unknownPromptMutations(
    state,
    scope,
    { ...tab, ...(turnEnds && { turnEnds }) },
    ended.filter(
      ({ messageId, state: end }) => end === 'ended' && !inChat(messageId),
    ),
    now,
  );
  for (const id of kept.rowIds) spent.add(id);
  if (!runtime?.queuedMessages?.some((row) => spent.has(row.id))) return left;
  const queuedMessageIds = runtime.queuedMessageIds.filter(
    (id) => !spent.has(id),
  );
  return [
    ...left,
    ...kept.mutations,
    {
      type: 'runtime.patched',
      chatId,
      runtime: {
        ...runtime,
        queuedMessageIds,
        queuedMessages: runtime.queuedMessages.filter(
          (row) => !spent.has(row.id),
        ),
        status:
          runtime.status === 'queued' && !queuedMessageIds.length
            ? 'idle'
            : runtime.status,
      },
    },
  ];
}

async function settleChat(
  repository: Pick<ChatStateV2Repository, 'transactWith'>,
  scope: ScopeKey,
  chatId: string,
  now: number,
  index: ChatState,
  options: SettleInterruptedChatsOptions,
  pass: SettlePass,
): Promise<boolean> {
  let read = false;
  let fenced: boolean | undefined;
  await repository.transactWith(
    scope,
    async (state, _revision, transaction) => {
      read = true;
      fenced = undefined;
      pass.settled = false;
      pass.undecided = true;
      const stored = state.tabsFile.tabs.find(({ id }) => id === chatId);
      const attempts = transaction.turnLaunchAttempts;
      const records = recordsOf(attempts);
      if (!stored || ownsChat(options, records, chatId)) {
        pass.undecided = false;
        return [];
      }
      const runtime = state.runtimeByChatId[chatId];
      const { tab, answers } = withoutUnsentAnswers(state, stored, attempts);
      const rollback = spendUnsentAnswers(attempts, answers);
      const turn = findCutOffTurn(
        scope,
        tab,
        runtime,
        records,
        options.onError,
        attempts,
      );
      if (
        options.mainMayHost &&
        runtime &&
        leftRunning(runtime) &&
        isUnreadable(attempts) &&
        !byScopedCaller(tab, undefined, turn.messageId)
      ) {
        pass.undecided = false;
        pass.fenced = true;
        throw new Error('Nothing readable says which host ran this turn.');
      }
      const restores: ChatCoreMutation[] = [...rollback];
      for (const record of turn.ended) {
        restores.push(
          ...restoreTurnLatch(state, chatId, latchOfUnrunLaunch(record)),
        );
        attempts?.put(record);
      }
      const saved = savedEnds(state, tab, turn.ended, records, now);
      restores.push(...saved.mutations);
      const withEndedRows = (left: ChatCoreMutation[]): ChatCoreMutation[] =>
        endedRowMutations(
          left,
          { state, scope, stored, tab: saved.tab, now },
          turn.ended,
          (messageId) => transaction.hasRemovedMessage(messageId),
        );
      if (!(runtime && leftRunning(runtime)) && turn.messageId === undefined) {
        pass.undecided = false;
        return [...restores, ...withEndedRows([])];
      }
      const mutations = await endCutOffTurn({
        scope,
        state,
        tab: saved.tab,
        turn,
        attempts,
        records,
        terminalActive: false,
        settleMismatch: true,
        runIsGone: true,
        now,
        settle: options,
      });
      if (!mutations) {
        fenced = mayStillRun(recordsOf(attempts), chatId);
        return [...restores, ...withEndedRows([])];
      }
      pass.undecided = false;
      pass.settled = true;
      return [
        ...restores,
        ...withEndedRows(mutations),
        ...workerTurnInputMutations(state, chatId, [
          runtime?.activeTurn?.userMessageId,
          runtime?.turn?.current?.userMessageId,
        ]),
      ];
    },
    {
      source: MUTATION_SOURCE,
      mutationId: `daemon-start-reconcile:${scope.projectId}:${scope.worktreeId}:${cycleKey(
        index,
        [chatId],
      )}`,
      chatIds: [chatId],
      fullTranscript: true,
      rawStreamCards: true,
    },
  );
  if (fenced !== undefined) pass.fenced = fenced;
  return !read || !pass.undecided;
}

export interface LostClaudeTerminal {
  readonly chatId: string;
  readonly sessionKey: string;
  readonly turnStartedBefore: number;
  readonly reason: 'lost' | 'stopped';
  readonly userMessageId?: string;
  readonly onTerminalEnded?: () => void;
}

export type LostTerminalTurnStatus = 'ended' | 'none' | 'newer' | 'live';

const TERMINAL_PROMPT_LEAD_MS = 10_000;

function lostTerminalPrompt(
  tab: ChatTab,
): { readonly messageId: string; readonly startedAt: number } | undefined {
  const roots = terminalRootTurns(tab.messages);
  const prompt = roots[roots.length - 1];
  if (
    !prompt ||
    prompt.turnCompleted ||
    tab.turnEnds?.[prompt.id] !== undefined ||
    tab.unacceptedTurnEnds?.[prompt.id] !== undefined
  )
    return undefined;
  const hasOpenTimer = tab.messages
    .slice(tab.messages.findIndex(({ id }) => id === prompt.id))
    .some(({ blocks }) => blocks.some(({ type }) => type === 'turn_timer'));
  const { turnState, startedAt } = tab.claudeTerminal ?? {};
  const isTerminalTurn =
    hasOpenTimer ||
    (turnState === 'running' &&
      startedAt !== undefined &&
      prompt.timestamp >= startedAt - TERMINAL_PROMPT_LEAD_MS);
  return isTerminalTurn
    ? { messageId: prompt.id, startedAt: prompt.timestamp }
    : undefined;
}

const IDLE_TERMINAL_HOLD_MS = 2 * 60_000;

function mayHoldPlanTurn(
  terminal: NonNullable<ChatTab['claudeTerminal']>,
  turnStartedAt: number | undefined,
  now: number,
): boolean {
  const { turnState, readyForInput, startedAt, lastHookAt } = terminal;
  if (turnState !== 'idle')
    return turnState !== 'exited' && turnState !== 'error';
  if (
    readyForInput !== true ||
    startedAt === undefined ||
    turnStartedAt === undefined ||
    startedAt < turnStartedAt
  )
    return true;
  return now < Math.max(startedAt, lastHookAt ?? 0) + IDLE_TERMINAL_HOLD_MS;
}

export async function endLostTerminalTurn(
  repository: Pick<ChatStateV2Repository, 'getState' | 'transactWith'>,
  scope: ScopeKey,
  lost: LostClaudeTerminal,
  now: number,
  options: SettleInterruptedChatsOptions = {},
): Promise<LostTerminalTurnStatus> {
  if (scope.projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID) return 'none';
  const index: ChatState = await repository.getState(
    scope,
    { chatIds: [] },
    { initializeIfMissing: false },
  );
  if (!index.tabsFile.tabs.some(({ id }) => id === lost.chatId)) return 'none';
  let status: LostTerminalTurnStatus = 'ended';
  await repository.transactWith(
    scope,
    async (state, _revision, transaction) => {
      const found = await lostTerminalMutations(
        scope,
        lost,
        now,
        options,
        state,
        transaction.turnLaunchAttempts,
      );
      status = typeof found === 'string' ? found : 'ended';
      return typeof found === 'string' ? [] : found;
    },
    {
      source: MUTATION_SOURCE,
      mutationId: `daemon-lost-terminal:${scope.projectId}:${scope.worktreeId}:${cycleKey(
        index,
        [
          `chat ${lost.chatId}`,
          `session ${lost.sessionKey}`,
          `before ${lost.turnStartedBefore}`,
          `reason ${lost.reason}`,
          `turn ${lost.userMessageId ?? ''}`,
        ],
      )}`,
      chatIds: [lost.chatId],
      fullTranscript: true,
      rawStreamCards: true,
    },
  );
  return status;
}

async function lostTerminalMutations(
  scope: ScopeKey,
  lost: LostClaudeTerminal,
  now: number,
  options: SettleInterruptedChatsOptions,
  state: ChatState,
  attempts: ChatTurnLaunchAttemptsView | undefined,
): Promise<ChatCoreMutation[] | LostTerminalTurnStatus> {
  const tab = state.tabsFile.tabs.find(({ id }) => id === lost.chatId);
  if (!tab || tab.kind === 'file' || tab.readOnly) return 'none';
  const records = recordsOf(attempts);
  const mayStillRun = (sessionKey: string): boolean =>
    !(lost.reason === 'stopped' && sessionKey === lost.sessionKey) &&
    options.isLiveTerminal?.(sessionKey) === true;
  if (ownsReportedChat(options, records, tab) || mayStillRun(lost.sessionKey))
    return 'live';
  const before = Math.min(lost.turnStartedBefore, now);
  const older = (at: number | undefined): boolean =>
    at !== undefined && at < before;

  const terminal = tab.claudeTerminal;
  const ours = terminal?.sessionKey === lost.sessionKey;
  const terminalActive = terminalTurnRuns(tab);
  const exits = terminalActive && ours && older(terminal?.startedAt);

  const runtime = state.runtimeByChatId[tab.id];
  const left = findCutOffTurn(
    scope,
    tab,
    runtime,
    records,
    options.onError,
    attempts,
  );
  const turn: Pick<CutOffTurn, 'messageId' | 'startedAt'> | undefined =
    (runtime && leftRunning(runtime)) || left.messageId !== undefined
      ? left
      : exits
        ? lostTerminalPrompt(tab)
        : undefined;
  const named = lost.userMessageId;
  if (turn && named !== undefined && turn.messageId !== named) return 'newer';
  const startedAt =
    turn?.startedAt ??
    runtime?.activeTurn?.startedAt ??
    runtime?.turn?.current?.startedAtMs;
  if (
    turn?.messageId !== undefined &&
    turn.messageId === tab.trackedPlanImplementation?.userMessageId &&
    terminal?.sessionKey !== undefined &&
    mayStillRun(terminal.sessionKey) &&
    mayHoldPlanTurn(terminal, startedAt, now)
  )
    return 'live';
  const othersTurn =
    terminalActive &&
    !exits &&
    (named === undefined ||
      (turn?.messageId === tab.trackedPlanImplementation?.userMessageId &&
        !older(terminal?.startedAt)));
  const ends = turn !== undefined && older(startedAt) && !othersTurn;

  if (!exits && !ends) {
    const recorded =
      turn === undefined
        ? (ours && terminal?.turnState === 'exited') ||
          (named !== undefined &&
            (tab.turnEnds?.[named] !== undefined ||
              tab.interruptedTurns?.[named] !== undefined))
        : ours && terminal?.turnState === 'exited' && startedAt !== undefined;
    if (recorded) return 'ended';
    return turn || terminalActive ? 'newer' : 'none';
  }
  const over =
    named === undefined
      ? left.ended.filter(
          (record) =>
            options.isOwnAttempt?.(record.attemptRef) !== true &&
            older(
              tab.messages.find(({ id }) => id === record.messageId)
                ?.timestamp ?? 0,
            ),
        )
      : [];
  const saved = savedEnds(state, tab, over, records, now);
  const ended = ends
    ? await endCutOffTurn({
        scope,
        state,
        tab: saved.tab,
        turn,
        attempts,
        records,
        terminalActive: exits,
        stopped: lost.reason === 'stopped',
        now,
        settle: options,
      })
    : undefined;
  if (!ended && !exits) return 'none';
  const restores: ChatCoreMutation[] = [...saved.mutations];
  for (const record of over) {
    restores.push(
      ...restoreTurnLatch(state, tab.id, latchOfUnrunLaunch(record)),
    );
    attempts?.put(record);
  }
  if (exits) lost.onTerminalEnded?.();
  return [
    ...(exits && terminal
      ? [
          {
            type: 'tab.metadata_patched' as const,
            tabId: tab.id,
            patch: {
              claudeTerminal: { ...terminal, turnState: 'exited' as const },
            },
          },
        ]
      : []),
    ...restores,
    ...(ended ?? (turn ? [] : endedTurnCleanup(state, tab))),
  ];
}

export async function scopesOfInterruptedChatTurns(
  operations: Pick<OperationServicePort, 'list' | 'statusBeforeRestart'>,
): Promise<ScopeKey[]> {
  const page = await operations.list({
    kinds: [CORE_CHAT_TURN_RUN_KIND],
    limit: DAEMON_CHAT_RECONCILE_RUN_LIMIT,
  });
  const scopes = new Map<string, ScopeKey>();
  for (const record of page.items) {
    const workspaceId = record.scope?.workspaceId;
    const worktreeId = record.scope?.worktreeId;
    if (workspaceId === undefined || worktreeId === undefined) continue;
    const before = await operations.statusBeforeRestart(record.operationId);
    if (before !== 'running' && before !== 'queued') continue;
    const scope = { projectId: workspaceId, worktreeId };
    scopes.set(scopeKeyOf(scope), scope);
  }
  return [...scopes.values()];
}

export async function reconcileDaemonChatHostOnStart(options: {
  readonly repository: ChatStateV2Repository;
  readonly operations: Pick<
    OperationServicePort,
    'list' | 'statusBeforeRestart'
  >;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly now: () => number;
  readonly settle?: (scope: ScopeKey) => SettleInterruptedChatsOptions;
  readonly onError?: (error: unknown, context: string) => void;
}): Promise<number> {
  if (!daemonWritesChats(options.ownership)) return 0;
  let settled = 0;
  for (const scope of await scopesOfInterruptedChatTurns(options.operations)) {
    try {
      settled += await reconcileDaemonChatScope(
        options.repository,
        scope,
        options.now(),
        options.settle?.(scope),
      );
    } catch (error) {
      options.onError?.(error, 'chat host start reconciliation');
    }
  }
  return settled;
}
