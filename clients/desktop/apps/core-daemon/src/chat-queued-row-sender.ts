import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  isPersonalQueueInput,
  type ChatQueueService,
  type SenderClaimCheck,
} from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { SENT_BY_APP_FIELDS } from '@canopy/core-runtime/node/agent/tools-on-turns';
import { createUsageLimitedChatsStore } from '@canopy/core-runtime/node/chat/usage-limited-chats-store';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  isBotDecisionWatcher,
  MainHostedScheduleIdSchema,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isWorkflowAssistantProject } from './chat-host-workflow-scopes';
import { isCoworkRoot } from './chat-turn-instructions';
import { requestStarter } from './chat-turn-starter';

type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type QueuedRow = NonNullable<
  ChatState['runtimeByChatId'][string]['queuedMessages']
>[number];
type QueuedRequest = QueuedRow['request'];
type Tab = ChatState['tabsFile']['tabs'][number];
type QueueSnapshot = ReturnType<
  ChatQueueService['getWorktreeSnapshots']
>[number];

interface SenderPlace {
  readonly dataRoot: string;
  readonly projectId: string;
  readonly worktreeId: string;
}

const said = (value: unknown): boolean => value !== undefined && value !== null;

export const rowIsAgents = (request: {
  readonly agentSent?: unknown;
  readonly agentSenderProvenance?: unknown;
  readonly hiddenContext?: unknown;
  readonly agentSendSetup?: unknown;
}): boolean =>
  said(request.agentSent) ||
  said(request.agentSenderProvenance) ||
  (isRecord(request.hiddenContext) &&
    request.hiddenContext.kind === 'agent-sender-context') ||
  said(request.agentSendSetup);

const WATCHER_SOURCES: ReadonlySet<unknown> = new Set([
  undefined,
  'user',
  'unknown',
]);

export const watcherSent = (request: Partial<QueuedRequest>): boolean => {
  const fired: unknown = request.watcherFired;
  const context: unknown = request.hiddenContext;
  return (
    isRecord(fired) &&
    typeof fired.kind === 'string' &&
    fired.kind.length > 0 &&
    (!said(context) ||
      (isRecord(context) && context.kind === 'canopy-watcher-event')) &&
    WATCHER_SOURCES.has(request.initiationSource) &&
    (request.remoteInput !== true || isBotDecisionWatcher(fired))
  );
};

export const waitsOnItsSender = (request: Partial<QueuedRequest>): boolean =>
  rowIsAgents(request) ||
  request.agentSenderProvenance !== undefined ||
  request.agentSent !== undefined ||
  request.nativeAutomationScheduleId !== undefined ||
  request.nativeAutomationRunInputId !== undefined ||
  !!request.watcherFired;

export function isScheduleRow(request: object): boolean {
  const field = (key: string): unknown => Reflect.get(request, key);
  return (
    field('initiationSource') === 'automation' &&
    typeof field('nativeAutomationScheduleId') === 'string' &&
    field('nativeAutomationRunInputId') !== undefined &&
    field('nativeAutomationRunInputId') === field('userMessageId') &&
    field('agentSenderProvenance') === undefined &&
    field('hiddenContext') === undefined &&
    SENT_BY_APP_FIELDS.every((key) => field(key) === undefined)
  );
}

export const onlyAScheduleSent = (request: QueuedRequest): boolean =>
  isScheduleRow(request) &&
  !rowIsAgents(request) &&
  request.remoteInput !== true &&
  MainHostedScheduleIdSchema.safeParse(request.nativeAutomationScheduleId)
    .success;

export const isServiceSentMessageId = (messageId: string): boolean =>
  /^automation-[0-9a-f]{40}$/.test(messageId);

export const isServiceSentAttempt = (record: {
  readonly messageId: string;
  readonly automationRun?: true;
  readonly queueRowEdited?: true;
  readonly manualResume?: true;
}): boolean =>
  isServiceSentMessageId(record.messageId) &&
  record.automationRun === true &&
  !record.queueRowEdited &&
  !record.manualResume;

export const rowRootId = (
  record: { readonly intent?: unknown } | undefined,
): string | undefined => {
  const intent = record?.intent;
  const root = isRecord(intent) ? intent.cwdRootId : undefined;
  return typeof root === 'string' ? root : undefined;
};

const limitedStarter = (request: QueuedRequest, cwdRootId?: string): boolean =>
  !isCoworkRoot(request.projectId, cwdRootId) &&
  !isBotProjectId(request.projectId) &&
  !isWorkflowAssistantProject(request.projectId) &&
  requestStarter(request) !== 'ordinary';

export const needsMainsChecks = (
  request: QueuedRequest,
  cwdRootId?: string,
): boolean => {
  if (onlyAScheduleSent(request))
    return (
      isBotProjectId(request.projectId) || limitedStarter(request, cwdRootId)
    );
  return (
    waitsOnItsSender({ ...request, watcherFired: undefined }) ||
    (!!request.watcherFired &&
      (!watcherSent(request) ||
        isBotProjectId(request.projectId) ||
        (request.initiationSource === 'unknown' &&
          limitedStarter(request, cwdRootId))))
  );
};

export const onlyAWatcherSent = (request: Partial<QueuedRequest>): boolean =>
  watcherSent(request) &&
  !waitsOnItsSender({ ...request, watcherFired: undefined });

export const mainChecksAtClaim = (request: QueuedRequest): boolean =>
  !rowIsAgents(request) &&
  (!request.watcherFired || watcherSent(request)) &&
  request.agentSenderProvenance === undefined &&
  request.agentSent === undefined &&
  (request.nativeAutomationScheduleId === undefined
    ? request.nativeAutomationRunInputId === undefined
    : MainHostedScheduleIdSchema.safeParse(request.nativeAutomationScheduleId)
        .success);

const ROLLBACK_HOLDS_FILE = 'automation-rollback-holds.json';

export async function rollbackHolds(
  dataRoot: string,
  request: Pick<
    QueuedRequest,
    'agentSenderProvenance' | 'nativeAutomationScheduleId'
  >,
): Promise<boolean> {
  const sender: unknown = request.agentSenderProvenance?.sender;
  const pipeline =
    request.nativeAutomationScheduleId === undefined &&
    isRecord(sender) &&
    sender.kind === 'pipeline'
      ? sender
      : undefined;
  const scheduleId =
    request.nativeAutomationScheduleId ?? pipeline?.automationId;
  return rollbackHoldsAny(dataRoot, scheduleId, pipeline?.pipelineId);
}

export async function rollbackHoldsAny(
  dataRoot: string,
  scheduleId: unknown,
  pipelineId: unknown,
): Promise<boolean> {
  if (scheduleId === undefined && pipelineId === undefined) return false;
  try {
    const parsed: unknown = JSON.parse(
      await readFile(join(dataRoot, ROLLBACK_HOLDS_FILE), 'utf8'),
    );
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      !Array.isArray(parsed.entries)
    )
      return true;
    return parsed.entries.some(
      (entry: unknown) =>
        !isRecord(entry) ||
        !Array.isArray(entry.pipelineIds) ||
        (scheduleId !== undefined && entry.scheduleId === scheduleId) ||
        (pipelineId !== undefined && entry.pipelineIds.includes(pipelineId)),
    );
  } catch (error) {
    return !(isRecord(error) && error.code === 'ENOENT');
  }
}

export const chatStopped = (state: ChatState, tab: Tab): boolean =>
  state.runtimeByChatId[tab.id]?.status === 'cancelled';

export const USAGE_LIMIT_HOLD_MS = 5 * 60_000;
const FARTHEST_RESET_MS = 366 * 24 * 60 * 60_000;

const usableEnd = (
  resetsAt: number | undefined,
  now: number,
): resetsAt is number =>
  typeof resetsAt === 'number' &&
  resetsAt > 0 &&
  resetsAt - now <= FARTHEST_RESET_MS;

async function interruptedChatEnd(
  { dataRoot, projectId, worktreeId }: SenderPlace,
  chatId: string,
  provider: string,
): Promise<number | undefined> {
  const currentId = worktreeIdForSavedReference(projectId, worktreeId);
  const entries = await createUsageLimitedChatsStore({
    dataRoot,
    platform: null,
  }).list(false);
  return entries.find(
    (entry) =>
      entry.projectId === projectId &&
      entry.worktreeId === currentId &&
      entry.chatId === chatId &&
      entry.provider === provider,
  )?.resetsAt;
}

export async function usageLimitHeldUntil(
  place: SenderPlace,
  tab: Tab,
  now: number,
): Promise<number | undefined> {
  const limit = tab.llmProviderUsageLimitBanner;
  if (!limit) return undefined;
  const { provider, resetsAt, detectedAt } = limit;
  if (usableEnd(resetsAt, now)) return resetsAt > now ? resetsAt : undefined;
  const listed = await interruptedChatEnd(place, tab.id, provider);
  if (usableEnd(listed, now) && listed > now) return listed;
  return Number.isFinite(detectedAt) &&
    Math.abs(now - detectedAt) < USAGE_LIMIT_HOLD_MS
    ? detectedAt + USAGE_LIMIT_HOLD_MS
    : undefined;
}

const limited = async (
  place: SenderPlace,
  tab: Tab,
  now: number,
): Promise<boolean> =>
  (await usageLimitHeldUntil(place, tab, now)) !== undefined;

const openQuestion = (state: ChatState, tab: Tab): boolean =>
  (state.tabsFile.pendingQuestions ?? []).some(
    (question) =>
      question.chatId === tab.id &&
      question.delivery !== 'async' &&
      question.answeredAt === undefined &&
      question.dismissedAt === undefined,
  );

const openApproval = (state: ChatState, tab: Tab): boolean =>
  state.tabsFile.pendingApprovals?.some(({ chatId }) => chatId === tab.id) ===
  true;

export async function heldApartFromLimit(
  dataRoot: string,
  state: ChatState,
  tab: Tab,
  request: QueuedRequest,
  checkApproval = false,
): Promise<boolean> {
  return (
    chatStopped(state, tab) ||
    openQuestion(state, tab) ||
    (checkApproval && openApproval(state, tab)) ||
    (await rollbackHolds(dataRoot, request))
  );
}

export async function senderRowHeld(
  place: SenderPlace,
  state: ChatState,
  tab: Tab,
  request: QueuedRequest,
  now: number,
  checkApproval = false,
): Promise<boolean> {
  return (
    (await limited(place, tab, now)) ||
    (await heldApartFromLimit(
      place.dataRoot,
      state,
      tab,
      request,
      checkApproval,
    ))
  );
}

export async function usageLimitTurn(
  place: SenderPlace,
  state: ChatState,
  chatId: string,
  rows: readonly QueuedRow[],
  now: number,
  recoverAgents = false,
): Promise<{ rowId: string } | { retry: boolean } | undefined> {
  const head = rows[0];
  if (!head || !waitsOnItsSender(head.request)) return undefined;
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  if (!tab || chatStopped(state, tab)) return { retry: false };
  if (!(await limited(place, tab, now)))
    return recoverAgents &&
      rowIsAgents(head.request) &&
      (await heldApartFromLimit(place.dataRoot, state, tab, head.request, true))
      ? { retry: true }
      : undefined;
  const wait = { retry: true };
  if (openQuestion(state, tab) || openApproval(state, tab)) return wait;
  for (const row of rows) {
    const { request } = row;
    if (
      row.dispatching ||
      row.admitting ||
      row.authenticationAttemptId !== undefined ||
      row.remoteCommandId !== undefined ||
      request.remoteInput
    )
      return wait;
    if (!waitsOnItsSender(request))
      return isPersonalQueueInput(request) ? { rowId: row.id } : wait;
    if (
      (request.agentSendSetup && !request.agentSendSetup.startedChat) ||
      (await rollbackHolds(place.dataRoot, request))
    )
      return wait;
  }
  return wait;
}

export function senderClaimCheck(options: {
  readonly place: SenderPlace;
  readonly chatId: string;
  readonly row: QueuedRow;
  readonly passed: readonly QueuedRow[];
  readonly now: () => number;
}): SenderClaimCheck {
  const { place, chatId } = options;
  return async (state) => {
    const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
    if (!tab || tab.kind === 'file' || chatStopped(state, tab)) return false;
    const waiting = new Set(
      (state.runtimeByChatId[chatId]?.queuedMessages ?? []).map(({ id }) => id),
    );
    const passed = options.passed.filter(({ id }) => waiting.has(id));
    const { dispatching: _taken, ...row } = options.row;
    void _taken;
    if (passed.length > 0) {
      const selected = await usageLimitTurn(
        place,
        state,
        chatId,
        [...passed, row],
        options.now(),
      );
      return (
        selected !== undefined &&
        'rowId' in selected &&
        selected.rowId === row.id
      );
    }
    return (
      !waitsOnItsSender(row.request) ||
      !(await senderRowHeld(
        place,
        state,
        tab,
        row.request,
        options.now(),
        true,
      ))
    );
  };
}

export async function storedSenderRowHold(
  repository: Pick<ChatStateV2Repository, 'getState'>,
  dataRoot: string,
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  queueEntryId: string | undefined,
  now: number,
  checkApproval = false,
): Promise<'held' | 'limit' | undefined> {
  const { projectId, worktreeId, chatId } = target;
  const state = await repository.getState(
    { projectId, worktreeId },
    { chatIds: [chatId] },
  );
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  const row = state.runtimeByChatId[chatId]?.queuedMessages?.find(
    ({ id }) => id === queueEntryId,
  );
  if (!tab || !row || !waitsOnItsSender(row.request)) return undefined;
  if (
    await heldApartFromLimit(dataRoot, state, tab, row.request, checkApproval)
  )
    return 'held';
  return (await limited({ dataRoot, projectId, worktreeId }, tab, now))
    ? 'limit'
    : undefined;
}

const mayWaitForLimit = (row: QueueSnapshot['queue'][number]): boolean =>
  row.turnPhase !== 'foreground' &&
  row.retryBlockedReason === undefined &&
  (row.waitingReason === undefined || row.waitingReason === 'desktop_app');

export async function usageLimitRowIds(
  place: SenderPlace,
  repository: Pick<ChatStateV2Repository, 'getState'>,
  snapshots: readonly QueueSnapshot[],
  now: number,
): Promise<ReadonlySet<string>> {
  const chatIds = snapshots.flatMap(({ chatId, queue }) =>
    queue.some(mayWaitForLimit) ? [chatId] : [],
  );
  if (chatIds.length === 0) return new Set();
  const { projectId, worktreeId } = place;
  const state = await repository.getState(
    { projectId, worktreeId },
    { chatIds },
    { initializeIfMissing: false },
  );
  const rowIds = new Set<string>();
  for (const tab of state.tabsFile.tabs) {
    if (
      !chatIds.includes(tab.id) ||
      chatStopped(state, tab) ||
      openQuestion(state, tab) ||
      openApproval(state, tab) ||
      !(await limited(place, tab, now))
    )
      continue;
    for (const { id, request } of state.runtimeByChatId[tab.id]
      ?.queuedMessages ?? [])
      if (waitsOnItsSender(request)) rowIds.add(id);
  }
  return rowIds;
}

export const withUsageLimitReason = (
  snapshot: QueueSnapshot,
  rowIds: ReadonlySet<string>,
): QueueSnapshot => ({
  ...snapshot,
  queue: snapshot.queue.map((row) =>
    rowIds.has(row.id) && mayWaitForLimit(row)
      ? { ...row, waitingReason: 'usage_limit' as const }
      : row,
  ),
});
