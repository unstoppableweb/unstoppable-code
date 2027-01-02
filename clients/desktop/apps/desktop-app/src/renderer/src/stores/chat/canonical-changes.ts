import { reuseEqualValue, sameJsonValue } from '@canopy/app-state';
import type {
  ArchivedChatSummary,
  ChatRuntimeState,
  ChatStateChange,
  ChatTabMetadataPatch,
  PersistedChatMessage,
  PersistedChatTab,
  PersistedPendingQuestion,
} from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_EVENT_TAB_IDENTITY_FIELDS,
  CORE_CHAT_EVENT_UNREAD_TAB_FIELDS_KEY,
} from '@canopy/protocol/canopy-core';
import {
  isChatThinkingLevel,
  isModelHarness,
  resolveProviderModelConfig,
} from '@canopy/desktop-shared/types';
import {
  overlayStreamBackedDelegationCard,
  type DelegatedAgentCallBlock,
} from '@canopy/agent-transcript';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import {
  mergeAgentModelConfig,
  readCodexSpeedRecord,
} from '@canopy/execution-engine/lib/codex-speed';
import {
  defineChatTabMetadataProperty,
  isSafeChatTabMetadataKey,
} from '@canopy/desktop-shared/chat-tab-metadata';
import {
  deriveCurrentTaskTodosFromMessages,
  deriveCurrentTodosFromMessages,
} from '@/lib/transcript-parser';
import { sanitizePersistedChatMessages } from '@/lib/chatMessageSanitization';
import { normalizePersistedUsage } from '@canopy/desktop-shared/lib/chat-usage-normalization';
import {
  beginTranscriptPerformanceStage,
  recordTranscriptPerformanceCounter,
} from '@/lib/transcript-performance';
import {
  isSameChat,
  preservePendingUserMessages,
  retirePendingSubmission,
  reconcilePendingTurn,
  reconcileQueueDispatch,
  presentDequeuedMessage,
  retireRemovedPendingTurn,
} from './optimistic-presentation';
import {
  codexSpeedFields,
  hasPendingLocalCodexSpeedWrite,
  recordCanonicalCodexSpeedWhilePending,
  tabRequestedCodexSpeed,
} from './codex-speed';
import {
  canKeepTranscriptWindowAfterReset,
  rebaseTranscriptWindow,
} from './transcript-reset';
import { fromPersistedTab, relabelFileTabs } from './persisted-tabs';
import { markFilePickUnread, resolveTabProviderType } from './tab-utils';
import { followEditedRow } from './queue-mirror';
import {
  preserveProvisionalFirstSendTitle,
  reconcileProvisionalTerminalFirstSend,
} from './provisional-first-send';
import {
  SENDING_LEASE_MS,
  type ChatTab,
  type DelegationStreamScopeHints,
  delegationStreamRunKey,
  type PendingQuestion,
  type SendingLease,
  type WorktreeChatState,
} from './types';

export interface CanonicalScopeProjection {
  delegationStreamHints?: DelegationStreamScopeHints;
  chatState: WorktreeChatState;
  archives: ArchivedChatSummary[];
  runtimeByChatId: Record<string, ChatRuntimeState>;
  pendingQuestions: Record<string, PendingQuestion>;
}

export interface CanonicalChangeContext {
  projectId: string;
  worktreeId: string;
}

export function chatRuntimeStatusToTabStatus(
  runtime: ChatRuntimeState,
): ChatTab['status'] {
  switch (runtime.status) {
    case 'starting':
    case 'streaming':
    case 'completing':
    case 'awaiting_input':
      return 'streaming';
    case 'failed':
      return 'error';
    case 'idle':
    case 'queued':
    case 'completed':
    case 'cancelled':
    case 'interrupted':
      return 'idle';
  }
}

export function emptyCompletionRecoveryForRuntime(
  runtime: ChatRuntimeState,
): ChatTab['emptyCompletionRecovery'] {
  return runtime.status === 'failed' &&
    runtime.error?.code === 'empty_completion'
    ? runtime.emptyCompletionRecovery
    : undefined;
}

export function createSendingLease(
  userMessageId: string,
  kind: SendingLease['kind'],
  now: number,
): SendingLease {
  return {
    userMessageId,
    kind,
    issuedAt: now,
    deadline: now + SENDING_LEASE_MS,
    state: 'pending',
  };
}

export function hasPendingSendingLease(
  tab: Pick<ChatTab, 'sendingLease'>,
  now: number,
): boolean {
  const lease = tab.sendingLease;
  return lease?.state === 'pending' && now < lease.deadline;
}

function runtimeEndsSendingLease(
  lease: SendingLease,
  runtime: ChatRuntimeState,
): boolean {
  if (chatRuntimeStatusToTabStatus(runtime) === 'streaming') {
    const activeUserMessageId = runtime.activeTurn?.userMessageId;
    return (
      activeUserMessageId === undefined ||
      activeUserMessageId === lease.userMessageId ||
      lease.kind === 'hook'
    );
  }
  return (
    (runtime.status === 'failed' ||
      runtime.status === 'cancelled' ||
      runtime.status === 'interrupted') &&
    (runtime.lastActivityAt ?? 0) >= lease.issuedAt
  );
}

export function settleSendingLease(
  tab: ChatTab,
  runtime: ChatRuntimeState | undefined,
): ChatTab {
  if (
    !tab.sendingLease ||
    !runtime ||
    !runtimeEndsSendingLease(tab.sendingLease, runtime)
  ) {
    return tab;
  }
  const next = { ...tab };
  delete next.sendingLease;
  return next;
}

export function withoutSendingLease(
  tab: ChatTab,
  userMessageId: string,
): ChatTab {
  if (tab.sendingLease?.userMessageId !== userMessageId) return tab;
  const next = { ...tab };
  delete next.sendingLease;
  return next;
}

export function expireSendingLease(
  worktreeChats: Record<string, WorktreeChatState>,
  key: string,
  chatId: string,
  userMessageId: string,
  now: number,
): Record<string, WorktreeChatState> {
  const wc = worktreeChats[key];
  const tab = wc?.tabs.find((candidate) => candidate.id === chatId);
  const lease = tab?.sendingLease;
  if (
    !wc ||
    !lease ||
    lease.userMessageId !== userMessageId ||
    lease.state !== 'pending' ||
    now < lease.deadline
  ) {
    return worktreeChats;
  }
  const expired: SendingLease = { ...lease, state: 'expired' };
  return {
    ...worktreeChats,
    [key]: {
      ...wc,
      tabs: wc.tabs.map((candidate) =>
        candidate.id === chatId
          ? { ...candidate, sendingLease: expired }
          : candidate,
      ),
    },
  };
}

function pendingTurnStopped(
  tab: ChatTab,
  status: ReturnType<typeof chatRuntimeStatusToTabStatus>,
): boolean {
  const promptId = tab.pendingTurn?.userMessageId;
  if (promptId === undefined) return false;
  const promptCommitted =
    tab.messages.some((message) => message.id === promptId) &&
    !tab.pendingUserMessages?.some((message) => message.id === promptId);
  return (
    status === 'error' ||
    (status === 'idle' &&
      (tab.cancelRequestedByUser === true || promptCommitted))
  );
}

function withoutPendingTurn(tab: ChatTab): ChatTab {
  const timerId = tab.pendingTurn?.timerMessage.id;
  return {
    ...tab,
    pendingTurn: undefined,
    messages: tab.messages.filter((message) => message.id !== timerId),
  };
}

export function retireFinishedPendingTurn(
  tab: ChatTab,
  runtime: ChatRuntimeState | undefined,
): ChatTab {
  return runtime !== undefined &&
    pendingTurnStopped(tab, chatRuntimeStatusToTabStatus(runtime))
    ? withoutPendingTurn(tab)
    : tab;
}

export function applyRuntimeStatusesToTabs(
  tabs: ChatTab[],
  runtimeByChatId: Record<string, ChatRuntimeState>,
): ChatTab[] {
  return tabs.map((current) => {
    const runtime = runtimeByChatId[current.id];
    if (!runtime) return current;
    const status = chatRuntimeStatusToTabStatus(runtime);
    const tab = retireFinishedPendingTurn(
      settleSendingLease(current, runtime),
      runtime,
    );
    const error = status === 'error' ? (runtime.error?.message ?? null) : null;
    const lastEventAt = latestChatActivityAt(
      tab.lastEventAt,
      runtime.lastActivityAt,
    );
    const emptyCompletionRecovery = emptyCompletionRecoveryForRuntime(runtime);
    if (
      tab.status === status &&
      tab.error === error &&
      tab.lastEventAt === lastEventAt &&
      tab.emptyCompletionRecovery?.turnUserMessageId ===
        emptyCompletionRecovery?.turnUserMessageId
    ) {
      return tab;
    }
    const next: ChatTab = {
      ...tab,
      status,
      error,
      lastEventAt,
      ...(emptyCompletionRecovery ? { emptyCompletionRecovery } : {}),
    };
    if (!emptyCompletionRecovery) delete next.emptyCompletionRecovery;
    return next;
  });
}

export function latestChatActivityAt(
  current: number | undefined,
  incoming: number | undefined,
): number | undefined {
  if (current === undefined) return incoming;
  if (incoming === undefined) return current;
  return Math.max(current, incoming);
}

function keepUnreadFile(previous: ChatTab, next: ChatTab): ChatTab {
  if (next.kind !== 'file' || next.filePath || !previous.filePath) return next;
  return {
    ...next,
    filePath: previous.filePath,
    ...(previous.pendingFilePick !== undefined
      ? { pendingFilePick: previous.pendingFilePick }
      : {}),
    description: previous.filePath,
    fileViewMode: next.fileViewMode ?? previous.fileViewMode,
    fileDiffContext: next.fileDiffContext ?? previous.fileDiffContext,
  };
}

function keepManualUnreadMark(next: ChatTab): void {
  if (next.unread !== true) delete next.unreadMarkedManually;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unreadTabFieldsOf(marker: unknown): readonly string[] | undefined {
  if (!Array.isArray(marker)) return undefined;
  return marker.filter((key): key is string => typeof key === 'string');
}

const SWITCHED_PROVIDER_FIELDS: readonly string[] = [
  'executionHarness',
  'executionHarnessExplicitlyChosen',
  'capturedHarness',
  'sdkSessionId',
  'globalInstructionsSnapshot',
  'codexReconstructionSeedId',
  'claudeForkSessionOnNextSend',
  'forkedFrom',
];

function mergeCarriedModelConfig(
  windowConfig: ChatTab['modelConfig'],
  convertedConfig: ChatTab['modelConfig'],
  carried: object,
  namesThinkingLevel: boolean,
): { config: ChatTab['modelConfig']; sentSpeed: boolean; answered: boolean } {
  if (!namesThinkingLevel) {
    const answeredConfig: ChatTab['modelConfig'] = { ...convertedConfig };
    if (windowConfig?.contextWindow !== undefined)
      answeredConfig.contextWindow = windowConfig.contextWindow;
    return { config: answeredConfig, sentSpeed: false, answered: true };
  }
  const base: ChatTab['modelConfig'] = { ...windowConfig };
  const sentConfig: unknown = Reflect.get(carried, 'modelConfig');
  const sentSpeed = readCodexSpeedRecord(sentConfig);
  if (sentSpeed !== undefined) Object.assign(base, codexSpeedFields(sentSpeed));
  const sentThinking: unknown = Reflect.get(carried, 'thinkingLevel');
  if (isChatThinkingLevel(sentThinking)) base.thinkingLevel = sentThinking;
  return { config: base, sentSpeed: sentSpeed !== undefined, answered: false };
}

export function preserveUnreadSnapshotTabFields(
  previous: ChatTab | undefined,
  next: ChatTab,
  unreadMarker: unknown = Reflect.get(
    Object(next),
    CORE_CHAT_EVENT_UNREAD_TAB_FIELDS_KEY,
  ),
  rawTab: unknown = undefined,
): ChatTab {
  if (!previous) return next;
  const unread = unreadTabFieldsOf(unreadMarker);
  if (unread === undefined) return next;
  const carried: object = isRecord(rawTab) ? rawTab : next;
  const switchedProvider =
    next.providerType !== undefined &&
    previous.providerType !== undefined &&
    next.providerType !== previous.providerType;
  const merged: ChatTab = { ...next };
  for (const key of unread) {
    if (
      CORE_CHAT_EVENT_TAB_IDENTITY_FIELDS.includes(
        key as (typeof CORE_CHAT_EVENT_TAB_IDENTITY_FIELDS)[number],
      )
    )
      continue;
    if (switchedProvider && SWITCHED_PROVIDER_FIELDS.includes(key)) continue;
    if (
      switchedProvider &&
      key === 'codexFastModeEnabled' &&
      next.providerType !== 'codex'
    )
      continue;
    if (!isSafeChatTabMetadataKey(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(previous, key)) continue;
    const value: unknown = Reflect.get(previous, key);
    if (value === undefined) continue;
    if (key === 'modelConfig') {
      if (switchedProvider) continue;
      const { config, sentSpeed, answered } = mergeCarriedModelConfig(
        previous.modelConfig,
        next.modelConfig,
        carried,
        unread.includes('thinkingLevel'),
      );
      merged.modelConfig = config;
      if (answered) {
        merged.thinkingLevel = next.thinkingLevel;
        merged.fastModeExplicit = next.fastModeExplicit;
        merged.codexFastModeEnabled = next.codexFastModeEnabled;
        continue;
      }
      if (typeof config?.thinkingLevel === 'string')
        merged.thinkingLevel = config.thinkingLevel;
      const isCodex = merged.providerType === 'codex';
      if (sentSpeed) {
        merged.fastModeExplicit = true;
        if (isCodex && typeof config?.fastMode === 'boolean')
          merged.codexFastModeEnabled = config.fastMode;
      } else {
        merged.fastModeExplicit = previous.fastModeExplicit;
        if (isCodex)
          merged.codexFastModeEnabled = previous.codexFastModeEnabled;
      }
      continue;
    }
    if (Reflect.get(carried, key) !== undefined) continue;
    if (key === 'filePath' && value === '') continue;
    defineChatTabMetadataProperty(merged, key, value);
    if (key === 'filePath' && previous.pendingFilePick !== undefined) {
      merged.pendingFilePick = previous.pendingFilePick;
      markFilePickUnread(previous.pendingFilePick);
    }
  }
  if (!switchedProvider && merged.executionHarness === undefined) {
    const sent: unknown = Reflect.get(carried, 'executionHarness');
    if (isModelHarness(sent)) {
      merged.executionHarness = sent;
    } else if (unread.includes('executionHarness')) {
      merged.executionHarness = previous.executionHarness;
    }
  }
  if (
    !switchedProvider &&
    Reflect.get(carried, 'executionHarnessExplicitlyChosen') === undefined
  ) {
    const sameHarness =
      merged.executionHarness !== undefined &&
      merged.executionHarness === previous.executionHarness;
    if (sameHarness) {
      merged.executionHarnessExplicitlyChosen =
        previous.executionHarnessExplicitlyChosen;
    } else {
      delete merged.executionHarnessExplicitlyChosen;
    }
  }
  keepManualUnreadMark(merged);
  return merged;
}

function preserveUnpushedTabFields(
  previous: ChatTab | undefined,
  next: ChatTab,
  pushed: PersistedChatTab,
  unreadMarker: unknown,
): ChatTab {
  if (!previous) return next;
  const unread = unreadTabFieldsOf(unreadMarker);
  if (unread === undefined) return next;
  const switchedProvider =
    pushed.providerType !== undefined &&
    previous.providerType !== undefined &&
    pushed.providerType !== previous.providerType;
  const merged: ChatTab = { ...next };
  let restored = 0;
  let routingRestored = false;
  for (const key of unread) {
    if (switchedProvider && SWITCHED_PROVIDER_FIELDS.includes(key)) continue;
    if (Object.prototype.hasOwnProperty.call(pushed, key)) continue;
    if (!isSafeChatTabMetadataKey(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(previous, key)) continue;
    const value: unknown = Reflect.get(previous, key);
    if (value === undefined) continue;
    defineChatTabMetadataProperty(merged, key, value);
    restored += 1;
    if (key === 'aiCreditsRouting') routingRestored = true;
  }
  if (pushed.filePath === '' && previous.filePath)
    merged.filePath = previous.filePath;
  if (
    !pushed.filePath &&
    merged.filePath &&
    previous.pendingFilePick !== undefined
  )
    merged.pendingFilePick = previous.pendingFilePick;
  if (
    routingRestored &&
    merged.aiCreditsRouting?.active === true &&
    !Object.prototype.hasOwnProperty.call(pushed, 'aiCreditsRouted') &&
    merged.aiCreditsRouted === undefined &&
    previous.aiCreditsRouted !== undefined
  ) {
    merged.aiCreditsRouted = previous.aiCreditsRouted;
    restored += 1;
  }
  if (Object.prototype.hasOwnProperty.call(pushed, 'unread'))
    keepManualUnreadMark(merged);
  if (restored > 0)
    recordTranscriptPerformanceCounter(
      'canonical_tab_fields_restored',
      restored,
    );
  return merged;
}

export function preserveRendererOnlyTabFields(
  previous: ChatTab | undefined,
  next: ChatTab,
): ChatTab {
  if (!previous) return next;
  if (
    !isSameChat(previous, next) &&
    (previous.pendingUserMessages?.some((row) => row.localSend?.timerId) ||
      previous.pendingQueueMessages?.length)
  )
    return next;
  next = keepUnreadFile(previous, next);
  const incomingBodyless = next.transcriptLoaded === false;
  const authoritativeMessages = incomingBodyless ? [] : next.messages;

  if (incomingBodyless) {
    const nextRevision = next.transcript?.transcriptRevision;
    const window = previous.transcriptWindow;
    next = {
      ...next,
      messages: previous.messages,
      transcriptLoaded: previous.transcriptLoaded,
      transcriptWindow:
        window && nextRevision !== undefined
          ? {
              ...window,
              ...(previous.transcriptLoaded !== false
                ? { transcriptRevision: nextRevision }
                : {}),
              totalMessages:
                next.transcript?.messageCount ??
                next.transcript?.committedMessageCount ??
                window.totalMessages,
            }
          : window,
    };
  } else if (
    previous.transcriptWindow?.view === 'turns' &&
    previous.transcript?.transcriptRevision !== undefined &&
    previous.transcript.transcriptRevision ===
      next.transcript?.transcriptRevision
  ) {
    next = {
      ...next,
      messages: previous.messages,
      transcriptLoaded: previous.transcriptLoaded,
      transcriptWindow: previous.transcriptWindow,
    };
  }

  const preserved: ChatTab = {
    ...next,
    ...(next.turnDiffs === undefined &&
    previous.turnDiffs !== undefined &&
    previous.createdAt === next.createdAt
      ? { turnDiffs: previous.turnDiffs }
      : {}),
    ...(previous.thinkingLevelExplicit && previous.model === next.model
      ? { thinkingLevelExplicit: true }
      : {}),
    ...((incomingBodyless || next.messages === previous.messages) &&
    previous.transcriptStale
      ? { transcriptStale: true }
      : {}),
    ...(previous.pairedReadAcknowledged === undefined
      ? {}
      : { pairedReadAcknowledged: previous.pairedReadAcknowledged }),
    pendingUserMessages: previous.pendingUserMessages,
    pendingTurn: previous.pendingTurn,
    turnSubmissions: previous.turnSubmissions,
    pendingQueueDispatch: previous.pendingQueueDispatch,
    pendingQueueMessages: previous.pendingQueueMessages,
    status: previous.status,
    error: previous.error,
    queuedMessages: previous.queuedMessages,
    ...(previous.queuedHookPlaceholder === true
      ? { queuedHookPlaceholder: true, queuedHookChatCreated: true }
      : {}),
    ...(previous.queuedHookPlaceholder === true && previous.queuedHookInfo
      ? { queuedHookInfo: previous.queuedHookInfo }
      : {}),
    messages:
      previous.queuedHookPlaceholder === true
        ? previous.messages
        : next.messages,
    ...(previous.pendingAttachments
      ? { pendingAttachments: previous.pendingAttachments }
      : {}),
    ...(previous.editingQueuedMessageIndex !== undefined
      ? { editingQueuedMessageIndex: previous.editingQueuedMessageIndex }
      : {}),
    ...(previous.editingQueuedMessageFocusAllowed !== undefined
      ? {
          editingQueuedMessageFocusAllowed:
            previous.editingQueuedMessageFocusAllowed,
        }
      : {}),
    ...(previous.pendingQueuedMessageEditId !== undefined
      ? { pendingQueuedMessageEditId: previous.pendingQueuedMessageEditId }
      : {}),
    ...(previous.lastEventAt !== undefined
      ? { lastEventAt: previous.lastEventAt }
      : {}),
    ...(previous.deferredToolsReload
      ? { deferredToolsReload: previous.deferredToolsReload }
      : {}),
    ...(previous.recheckAfterWorktreeSetup !== undefined
      ? { recheckAfterWorktreeSetup: previous.recheckAfterWorktreeSetup }
      : {}),
    ...(previous.staleSessionResumeId !== undefined
      ? { staleSessionResumeId: previous.staleSessionResumeId }
      : {}),
    ...(previous.emptyCompletionRecovery !== undefined
      ? { emptyCompletionRecovery: previous.emptyCompletionRecovery }
      : {}),
    ...(previous.cancelRequestedByUser !== undefined
      ? { cancelRequestedByUser: previous.cancelRequestedByUser }
      : {}),
    ...(previous.stoppedTurnResume !== undefined
      ? { stoppedTurnResume: previous.stoppedTurnResume }
      : {}),
    ...(previous.sendRefusal !== undefined
      ? { sendRefusal: previous.sendRefusal }
      : {}),
    ...(previous.cloudStop !== undefined
      ? { cloudStop: previous.cloudStop }
      : {}),
    ...(previous.sendingLease !== undefined
      ? { sendingLease: previous.sendingLease }
      : {}),
    ...(previous.accountProxyRouted !== undefined
      ? { accountProxyRouted: previous.accountProxyRouted }
      : {}),
    ...(previous.evictedSubagentRoot !== undefined &&
    next.transcriptLoaded === false
      ? { evictedSubagentRoot: previous.evictedSubagentRoot }
      : {}),
  };
  return reconcileProvisionalTerminalFirstSend(
    preservePendingUserMessages(
      withoutDeliveredQueueRows(
        preserveProvisionalFirstSendTitle(previous, preserved),
      ),
      preserved.messages,
      authoritativeMessages,
    ),
    authoritativeMessages,
  );
}

function sanitizeOneMessage(
  message: PersistedChatMessage,
): PersistedChatMessage | undefined {
  return sanitizePersistedChatMessages([message])[0];
}

function withDerivedTodos(tab: ChatTab): ChatTab {
  const finishPerformanceStage = beginTranscriptPerformanceStage(
    'todo_projection',
    { messages: tab.messages.length },
  );
  const currentTodos = deriveCurrentTodosFromMessages(tab.messages);
  const currentTaskTodos = deriveCurrentTaskTodosFromMessages(tab.messages);
  const next = { ...tab };
  if (currentTodos && currentTodos.length > 0) {
    next.currentTodos = currentTodos;
  } else {
    delete next.currentTodos;
  }
  if (currentTaskTodos && currentTaskTodos.length > 0) {
    next.currentTaskTodos = currentTaskTodos;
  } else {
    delete next.currentTaskTodos;
  }
  finishPerformanceStage();
  return next;
}

type TodoProjection = 'derive' | 'transcript';

function updateTabMessages(
  chatState: WorktreeChatState,
  chatId: string,
  update: (messages: PersistedChatMessage[]) => PersistedChatMessage[],
  todoProjection: TodoProjection,
): WorktreeChatState {
  const index = chatState.tabs.findIndex((tab) => tab.id === chatId);
  if (index === -1) return chatState;
  const tab = chatState.tabs[index];
  const nextMessages = update(tab.messages);
  if (nextMessages === tab.messages) return chatState;
  const tabs = chatState.tabs.slice();
  const nextTab: ChatTab = { ...tab, messages: nextMessages };
  tabs[index] =
    todoProjection === 'derive' ? withDerivedTodos(nextTab) : nextTab;
  return { ...chatState, tabs };
}

function withoutDeliveredQueueRows(tab: ChatTab): ChatTab {
  const delivery = tab.inputDelivery;
  if (!tab.pendingQueueMessages?.length || !delivery?.rows.length) return tab;
  for (const entry of tab.pendingQueueMessages) {
    if (delivery.rows.some((row) => row.id === entry.userMessageId))
      tab = retirePendingSubmission(tab, entry.userMessageId);
  }
  return tab;
}

function applySettingsPatchToTab(
  tab: ChatTab,
  patch: ChatTabMetadataPatch,
  ctx: CanonicalChangeContext,
): ChatTab {
  const next: ChatTab = { ...tab };
  if (tab.queuedHookPlaceholder && patch.approvalMode !== undefined)
    next.queuedHookChatCreated = true;
  const {
    modelConfig,
    planMode,
    proposalMode,
    thinkingLevel,
    usage,
    ...metadata
  } = patch;
  let patchedFilePath: string | undefined;
  for (const [key, value] of Object.entries(metadata)) {
    if (!isSafeChatTabMetadataKey(key)) continue;
    if (value === undefined) continue;
    if (key === 'filePath' && typeof value === 'string') {
      patchedFilePath = value;
    }
    if (value === null) Reflect.deleteProperty(next, key);
    else defineChatTabMetadataProperty(next, key, value);
  }
  if (metadata.unread !== undefined) keepManualUnreadMark(next);
  if (planMode !== undefined) next.planMode = planMode ?? false;
  if (proposalMode !== undefined) {
    next.proposalMode = proposalMode ?? 'optional';
  }
  if (thinkingLevel !== undefined) {
    next.thinkingLevel = thinkingLevel ?? 'high';
  }
  if (
    tab.kind === 'file' &&
    tab.filePath === '' &&
    typeof metadata.title === 'string' &&
    patchedFilePath === undefined
  )
    delete next.filePath;
  if (tab.kind === 'file' && patchedFilePath !== undefined) {
    next.description = patchedFilePath;
    delete next.pendingFilePick;
  }
  if (modelConfig === null) {
    const providerType =
      patch.providerType ?? resolveTabProviderType(next) ?? 'claude';
    const resolved = resolveProviderModelConfig(
      providerType,
      {
        thinkingLevel: next.thinkingLevel,
        codexFastModeEnabled: next.codexFastModeEnabled,
      },
      undefined,
    );
    next.modelConfig = resolved;
    next.thinkingLevel = resolved.thinkingLevel;
    next.fastModeExplicit = typeof next.codexFastModeEnabled === 'boolean';
  } else if (modelConfig !== undefined) {
    const providerType =
      patch.providerType ?? resolveTabProviderType(next) ?? 'claude';
    const mergedInput = mergeAgentModelConfig(tab.modelConfig, modelConfig);
    const resolved = resolveProviderModelConfig(
      providerType,
      {
        thinkingLevel: modelConfig.thinkingLevel ?? tab.thinkingLevel,
        modelConfig: mergedInput,
      },
      undefined,
    );
    next.modelConfig = resolved;
    next.thinkingLevel = resolved.thinkingLevel;
    const patchedSpeed = readCodexSpeedRecord({
      speed: modelConfig.speed,
      fastMode: modelConfig.fastMode,
    });
    if (
      patchedSpeed !== undefined &&
      hasPendingLocalCodexSpeedWrite(ctx.projectId, ctx.worktreeId, tab.id)
    ) {
      recordCanonicalCodexSpeedWhilePending(
        ctx.projectId,
        ctx.worktreeId,
        tab.id,
        patchedSpeed,
      );
      next.modelConfig = {
        ...resolved,
        ...codexSpeedFields(tabRequestedCodexSpeed(tab)),
      };
    } else if (patchedSpeed !== undefined) {
      next.fastModeExplicit = true;
      if (providerType === 'codex') {
        next.codexFastModeEnabled = resolved.fastMode;
      }
    }
  }
  if (usage === null) {
    delete next.usage;
  } else if (usage !== undefined) {
    next.usage = normalizePersistedUsage(
      usage,
      next.model,
      next.aiCreditsRouted,
      next.executionHarness ??
        (next.providerType === 'opencode' ? 'opencode' : undefined),
    );
  }
  return next.inputDelivery !== tab.inputDelivery
    ? withoutDeliveredQueueRows(next)
    : next;
}

function toPendingQuestion(
  question: PersistedPendingQuestion,
  ctx: CanonicalChangeContext,
): PendingQuestion {
  return {
    requestId: question.requestId,
    projectId: ctx.projectId,
    worktreeId: ctx.worktreeId,
    chatId: question.chatId,
    questions: question.questions,
    ...(question.answers ? { answers: question.answers } : {}),
    ...(question.answeredAt !== undefined
      ? { answeredAt: question.answeredAt }
      : {}),
    ...(question.toolUseId ? { toolUseId: question.toolUseId } : {}),
    ...(question.delivery ? { delivery: question.delivery } : {}),
    ...(question.dismissedAt !== undefined
      ? { dismissedAt: question.dismissedAt }
      : {}),
  };
}

function resolveActiveTabId(tabs: ChatTab[], preferredId: string): string {
  return tabs.some((tab) => tab.id === preferredId)
    ? preferredId
    : (tabs[0]?.id ?? '');
}

function sameCardExceptStreamRevision(
  current: DelegatedAgentCallBlock,
  next: DelegatedAgentCallBlock,
): boolean {
  const { streamRevision: currentRevision, ...currentCard } = current;
  const { streamRevision: nextRevision, ...nextCard } = next;
  void currentRevision;
  void nextRevision;
  return stableStringify(currentCard) === stableStringify(nextCard);
}

function applyOneChange(
  projection: CanonicalScopeProjection,
  change: ChatStateChange,
  ctx: CanonicalChangeContext,
  todoProjection: TodoProjection,
): CanonicalScopeProjection {
  switch (change.type) {
    case 'delegation.card_state_updated':
      return {
        ...projection,
        chatState: updateTabMessages(
          projection.chatState,
          change.chatId,
          (messages) => {
            let changed = false;
            const next = messages.map((message) => {
              let blocksChanged = false;
              const blocks = message.blocks.map((block) => {
                if (
                  block.type !== 'delegated_agent_call' ||
                  block.transcriptStore !== 'chat-stream-v2' ||
                  block.delegationId !== change.delegationId ||
                  block.runGeneration !== change.runGeneration
                )
                  return block;
                const overlaid = overlayStreamBackedDelegationCard(
                  block,
                  change.cardState,
                  change.streamRevision,
                );
                if (sameCardExceptStreamRevision(block, overlaid)) return block;
                blocksChanged = true;
                return overlaid;
              });
              if (!blocksChanged) return message;
              changed = true;
              return { ...message, blocks };
            });
            return changed ? next : messages;
          },
          todoProjection,
        ),
      };
    case 'tab.upserted': {
      const converted = fromPersistedTab(
        change.tab,
        undefined,
        Reflect.get(change, CORE_CHAT_EVENT_UNREAD_TAB_FIELDS_KEY),
      );
      const tabs = projection.chatState.tabs.slice();
      const index = tabs.findIndex((tab) => tab.id === converted.id);
      if (index === -1) {
        tabs.push(converted);
      } else {
        const previous = tabs[index];
        const { turnDiffs: _records, ...withoutRecords } = previous;
        void _records;
        const shown =
          'turnRecordsChanged' in change &&
          change.turnRecordsChanged === true &&
          previous.createdAt === converted.createdAt
            ? previous
            : withoutRecords;
        const unread: unknown = Reflect.get(
          change,
          CORE_CHAT_EVENT_UNREAD_TAB_FIELDS_KEY,
        );
        const kept = preserveRendererOnlyTabFields(
          shown,
          preserveUnpushedTabFields(shown, converted, change.tab, unread),
        );
        const updated =
          unread === undefined ? keepStagedSendTime(shown, kept) : kept;
        tabs[index] =
          updated.messages === previous.messages
            ? reuseEqualValue(previous, updated)
            : updated;
      }
      return {
        ...projection,
        chatState: {
          ...projection.chatState,
          tabs: relabelFileTabs(tabs),
          activeTabId: resolveActiveTabId(
            tabs,
            projection.chatState.activeTabId,
          ),
        },
      };
    }
    case 'tab.removed': {
      const tabs = projection.chatState.tabs.filter(
        (tab) => tab.id !== change.tabId,
      );
      if (tabs.length === projection.chatState.tabs.length) return projection;
      const chatState: WorktreeChatState = {
        ...projection.chatState,
        tabs: relabelFileTabs(tabs),
        activeTabId: resolveActiveTabId(tabs, projection.chatState.activeTabId),
      };
      if (chatState.lastActiveEditableChatId === change.tabId) {
        delete chatState.lastActiveEditableChatId;
      }
      const runtimeByChatId = { ...projection.runtimeByChatId };
      delete runtimeByChatId[change.tabId];
      const pendingQuestions = Object.fromEntries(
        Object.entries(projection.pendingQuestions).filter(
          ([, question]) => question.chatId !== change.tabId,
        ),
      );
      return { ...projection, chatState, runtimeByChatId, pendingQuestions };
    }
    case 'tab.metadata_patched': {
      const index = projection.chatState.tabs.findIndex(
        (tab) => tab.id === change.tabId,
      );
      if (index === -1) return projection;
      const tabs = projection.chatState.tabs.slice();
      const patched = applySettingsPatchToTab(tabs[index], change.patch, ctx);
      if (sameJsonValue(tabs[index], patched)) return projection;
      tabs[index] = patched;
      return {
        ...projection,
        chatState: { ...projection.chatState, tabs: relabelFileTabs(tabs) },
      };
    }
    case 'tab.order_changed': {
      const byId = new Map(
        projection.chatState.tabs.map((tab) => [tab.id, tab]),
      );
      const ordered: ChatTab[] = [];
      for (const tabId of change.tabIds) {
        const tab = byId.get(tabId);
        if (tab) {
          ordered.push(tab);
          byId.delete(tabId);
        }
      }
      for (const tab of projection.chatState.tabs) {
        if (byId.has(tab.id)) ordered.push(tab);
      }
      return {
        ...projection,
        chatState: { ...projection.chatState, tabs: ordered },
      };
    }
    case 'tab.active_changed': {
      const chatState: WorktreeChatState = {
        ...projection.chatState,
        activeTabId: resolveActiveTabId(
          projection.chatState.tabs,
          change.activeTabId,
        ),
      };
      if (change.lastActiveEditableChatId !== undefined) {
        chatState.lastActiveEditableChatId = change.lastActiveEditableChatId;
      }
      if (change.lastActiveChatProvider !== undefined) {
        chatState.lastActiveChatProvider = change.lastActiveChatProvider;
      }
      return { ...projection, chatState };
    }
    case 'message.upserted': {
      const sanitized = sanitizeOneMessage(change.message);
      if (!sanitized) return projection;
      return {
        ...projection,
        chatState: updateTabMessages(
          projection.chatState,
          change.chatId,
          (messages) => {
            const index = messages.findIndex(
              (message) => message.id === sanitized.id,
            );
            if (index === -1) {
              const anchor = change.afterMessageId
                ? messages.findIndex(
                    (message) => message.id === change.afterMessageId,
                  )
                : -1;
              if (change.afterMessageId && anchor < 0) return messages;
              const next = messages.slice();
              let insertAt = anchor < 0 ? next.length : anchor + 1;
              while (
                insertAt < next.length &&
                next[insertAt]?.parentBlockId === change.afterMessageId
              )
                insertAt += 1;
              next.splice(insertAt, 0, sanitized);
              return next;
            }
            const next = messages.slice();
            next[index] = sanitized;
            return next;
          },
          todoProjection,
        ),
      };
    }
    case 'message.removed': {
      const chatState = updateTabMessages(
        projection.chatState,
        change.chatId,
        (messages) => {
          const next = messages.filter(
            (message) => message.id !== change.messageId,
          );
          return next.length === messages.length ? messages : next;
        },
        todoProjection,
      );
      const tabs = chatState.tabs.map((tab) => {
        if (tab.id !== change.chatId) return tab;
        return retireRemovedPendingTurn(tab, change.messageId);
      });
      return {
        ...projection,
        chatState: tabs.every((tab, index) => tab === chatState.tabs[index])
          ? chatState
          : { ...chatState, tabs },
      };
    }
    case 'transcript.updated': {
      return {
        ...projection,
        chatState: {
          ...projection.chatState,
          tabs: projection.chatState.tabs.map((tab) =>
            tab.id !== change.chatId
              ? tab
              : {
                  ...tab,
                  transcript: change.transcript,
                  currentTodos: change.transcript.todos,
                  currentTaskTodos: change.transcript.taskTodos,
                  ...(change.reset
                    ? {
                        transcriptLoaded: false,
                        transcriptWindow: tab.transcriptWindow
                          ? {
                              ...tab.transcriptWindow,
                              transcriptRevision:
                                change.transcript.transcriptRevision,
                              totalMessages:
                                change.transcript.messageCount ??
                                change.transcript.committedMessageCount ??
                                tab.transcriptWindow.totalMessages,
                            }
                          : {
                              view: 'turns',
                              turns: [],
                              messageOrdinals: {},
                              totalMessages:
                                change.transcript.messageCount ??
                                change.transcript.committedMessageCount ??
                                0,
                              transcriptRevision:
                                change.transcript.transcriptRevision,
                            },
                      }
                    : tab.transcriptWindow && tab.transcriptLoaded !== false
                      ? {
                          transcriptWindow: {
                            ...tab.transcriptWindow,
                            transcriptRevision:
                              change.transcript.transcriptRevision,
                            totalMessages:
                              change.transcript.messageCount ??
                              change.transcript.committedMessageCount,
                          },
                        }
                      : {}),
                },
          ),
        },
      };
    }
    case 'messages.replaced': {
      const sanitized = sanitizePersistedChatMessages(change.messages);
      const chatState = updateTabMessages(
        projection.chatState,
        change.chatId,
        () => sanitized,
        todoProjection,
      );
      return {
        ...projection,
        chatState: {
          ...chatState,
          tabs: chatState.tabs.map((tab) => {
            if (
              tab.id !== change.chatId ||
              (!tab.pendingUserMessages?.length &&
                !tab.pendingQueueMessages?.length)
            )
              return tab;
            for (const id of change.removedMessageIds)
              tab = retireRemovedPendingTurn(tab, id);
            return preservePendingUserMessages(tab, tab.messages, sanitized);
          }),
        },
      };
    }
    case 'pending_question.upserted': {
      return {
        ...projection,
        pendingQuestions: {
          ...projection.pendingQuestions,
          [change.question.requestId]: toPendingQuestion(change.question, ctx),
        },
      };
    }
    case 'pending_question.removed': {
      if (!(change.requestId in projection.pendingQuestions)) {
        return projection;
      }
      const pendingQuestions = { ...projection.pendingQuestions };
      delete pendingQuestions[change.requestId];
      return { ...projection, pendingQuestions };
    }
    case 'runtime.patched': {
      const runtimeByChatId = {
        ...projection.runtimeByChatId,
        [change.chatId]: change.runtime,
      };
      const index = projection.chatState.tabs.findIndex(
        (tab) => tab.id === change.chatId,
      );
      let chatState = projection.chatState;
      if (index !== -1) {
        const currentTab = chatState.tabs[index];
        const tab = settleSendingLease(currentTab, change.runtime);
        const status = chatRuntimeStatusToTabStatus(change.runtime);
        const error =
          status === 'error' ? (change.runtime.error?.message ?? null) : null;
        const lastEventAt = latestChatActivityAt(
          tab.lastEventAt,
          change.runtime.lastActivityAt,
        );
        const stopped = pendingTurnStopped(tab, status);
        const emptyCompletionRecovery = emptyCompletionRecoveryForRuntime(
          change.runtime,
        );
        if (
          stopped ||
          tab !== currentTab ||
          tab.status !== status ||
          tab.error !== error ||
          tab.lastEventAt !== lastEventAt ||
          tab.emptyCompletionRecovery?.turnUserMessageId !==
            emptyCompletionRecovery?.turnUserMessageId
        ) {
          const tabs = chatState.tabs.slice();
          const nextTab: ChatTab = {
            ...(stopped ? withoutPendingTurn(tab) : tab),
            status,
            error,
            lastEventAt,
            ...(emptyCompletionRecovery ? { emptyCompletionRecovery } : {}),
          };
          if (!emptyCompletionRecovery) delete nextTab.emptyCompletionRecovery;
          tabs[index] = nextTab;
          chatState = { ...chatState, tabs };
        }
      }
      return { ...projection, chatState, runtimeByChatId };
    }
    case 'archive.upserted': {
      const index = projection.archives.findIndex(
        (entry) => entry.chatId === change.archive.chatId,
      );
      const archives = projection.archives.slice();
      if (index === -1) archives.unshift(change.archive);
      else archives[index] = change.archive;
      return { ...projection, archives };
    }
    case 'archive.removed': {
      const archives = projection.archives.filter(
        (entry) => entry.chatId !== change.chatId,
      );
      if (archives.length === projection.archives.length) return projection;
      return { ...projection, archives };
    }
    case 'archive.read_state_changed': {
      const index = projection.archives.findIndex(
        (entry) => entry.chatId === change.chatId,
      );
      if (index === -1) return projection;
      if (projection.archives[index].unread === change.unread) {
        return projection;
      }
      const archives = projection.archives.slice();
      archives[index] = { ...archives[index], unread: change.unread };
      return { ...projection, archives };
    }
    case 'chat.initiated':
      return projection;
    case 'messages.omitted': {
      const tab = projection.chatState.tabs.find(
        (tab) => tab.id === change.chatId,
      );
      if (!tab || tab.transcriptStale) return projection;
      return {
        ...projection,
        chatState: {
          ...projection.chatState,
          tabs: projection.chatState.tabs.map((tab) =>
            tab.id === change.chatId ? { ...tab, transcriptStale: true } : tab,
          ),
        },
      };
    }
  }
}

function keepStagedSendTime(shown: ChatTab, next: ChatTab): ChatTab {
  return shown.scheduledSendDraft && !next.scheduledSendDraft
    ? { ...next, scheduledSendDraft: shown.scheduledSendDraft }
    : next;
}

function applyDelegationHintChange(
  projection: CanonicalScopeProjection,
  change: ChatStateChange,
): CanonicalScopeProjection {
  const hints = projection.delegationStreamHints;
  if (change.type === 'tab.removed') {
    if (!hints) return projection;
    const prefix = `${change.tabId}:`;
    const entries = Object.entries(hints.runs);
    const kept = entries.filter(([key]) => !key.startsWith(prefix));
    return kept.length === entries.length
      ? projection
      : {
          ...projection,
          delegationStreamHints: { ...hints, runs: Object.fromEntries(kept) },
        };
  }
  if (change.type !== 'delegation.card_state_updated') return projection;
  const current: DelegationStreamScopeHints = hints ?? { epoch: 0, runs: {} };
  const prefix = `${change.chatId}:${change.delegationId}:`;
  const key = delegationStreamRunKey(
    change.chatId,
    change.delegationId,
    change.runGeneration,
  );
  const entries = Object.entries(current.runs);
  const generations = entries.filter(([run]) => run.startsWith(prefix));
  if (
    generations.some(
      ([run]) => Number(run.slice(prefix.length)) > change.runGeneration,
    )
  ) {
    return projection;
  }
  const previous = current.runs[key];
  const streamRevision = Math.max(
    previous?.streamRevision ?? 0,
    change.streamRevision,
  );
  const cardRevision = Math.max(
    previous?.cardRevision ?? 0,
    change.cardRevision,
  );
  if (
    previous?.streamRevision === streamRevision &&
    previous.cardRevision === cardRevision
  ) {
    return projection;
  }
  const runs = Object.fromEntries(
    entries.filter(([run]) => !run.startsWith(prefix)),
  );
  runs[key] = { streamRevision, cardRevision };
  return { ...projection, delegationStreamHints: { ...current, runs } };
}

export function applyCanonicalChanges(
  projection: CanonicalScopeProjection,
  changes: readonly ChatStateChange[],
  ctx: CanonicalChangeContext,
): CanonicalScopeProjection {
  const finishPerformanceStage = beginTranscriptPerformanceStage(
    'canonical_apply',
    { changes: changes.length },
  );
  recordTranscriptPerformanceCounter('canonical_changes', changes.length);
  const lastTranscriptUpdateByChat = new Map<string, number>();
  changes.forEach((change, index) => {
    if (change.type === 'transcript.updated') {
      lastTranscriptUpdateByChat.set(change.chatId, index);
    }
  });
  let next = projection;
  for (let changeIndex = 0; changeIndex < changes.length; changeIndex += 1) {
    const change = changes[changeIndex];
    next = applyDelegationHintChange(next, change);
    recordTranscriptPerformanceCounter(
      `canonical_change_${change.type.replace(/\./g, '_')}`,
    );
    if (change.type === 'runtime.patched') {
      const previousIds =
        next.runtimeByChatId[change.chatId]?.queuedMessageIds ?? [];
      const removedIds = previousIds.filter(
        (id) => !change.runtime.queuedMessageIds.includes(id),
      );
      if (removedIds.length) {
        const cancelled = changes.some(
          (candidate) =>
            candidate.type === 'message.removed' &&
            candidate.chatId === change.chatId,
        );
        const tabs = next.chatState.tabs.map((tab) => {
          if (tab.id !== change.chatId) return tab;
          const row =
            removedIds.length === 1
              ? tab.queuedMessages.find(
                  (row) => row.hostQueueEntryId === removedIds[0],
                )
              : undefined;
          const updated = followEditedRow(tab, {
            ...tab,
            queuedMessages: tab.queuedMessages.filter(
              (row) =>
                !row.hostQueueEntryId ||
                !removedIds.includes(row.hostQueueEntryId),
            ),
          });
          const ownedByInputDelivery =
            row !== undefined &&
            tab.inputDelivery?.rows.some(
              (delivery) =>
                delivery.text === row.text &&
                (delivery.origin ?? 'desktop') === (row.origin ?? 'desktop'),
            );
          return row?.origin === 'desktop' &&
            !row.watcherFired &&
            !cancelled &&
            !ownedByInputDelivery
            ? presentDequeuedMessage(
                updated,
                row,
                change.runtime.lastActivityAt ?? row.enqueuedAtMs ?? 0,
              )
            : updated;
        });
        next = { ...next, chatState: { ...next.chatState, tabs } };
      }
    }
    const todoProjection: TodoProjection =
      'chatId' in change &&
      (lastTranscriptUpdateByChat.get(change.chatId) ?? -1) > changeIndex
        ? 'transcript'
        : 'derive';
    if (change.type === 'transcript.updated' && change.reset) {
      const previous = projection.chatState.tabs.find(
        (tab) => tab.id === change.chatId,
      );
      if (previous && canKeepTranscriptWindowAfterReset(previous, changes)) {
        next = applyOneChange(
          next,
          { ...change, reset: false },
          ctx,
          todoProjection,
        );
        next = {
          ...next,
          chatState: {
            ...next.chatState,
            tabs: next.chatState.tabs.map((tab) =>
              tab.id === change.chatId
                ? {
                    ...tab,
                    transcriptWindow: rebaseTranscriptWindow(
                      { ...previous, transcriptWindow: tab.transcriptWindow },
                      tab.messages,
                    ),
                  }
                : tab,
            ),
          },
        };
      } else {
        next = applyOneChange(next, change, ctx, todoProjection);
      }
    } else {
      next = applyOneChange(next, change, ctx, todoProjection);
    }
    if (change.type === 'message.upserted') {
      const messageId = change.message.id;
      const tabs = next.chatState.tabs.map((tab) => {
        if (
          tab.id !== change.chatId ||
          (!tab.pendingUserMessages?.length &&
            !tab.pendingQueueMessages?.length &&
            !tab.pendingTurn &&
            !tab.pendingQueueDispatch)
        )
          return tab;
        tab = reconcileProvisionalTerminalFirstSend(
          reconcileQueueDispatch(tab, [change.message]),
          [change.message],
        );
        return reconcilePendingTurn(retirePendingSubmission(tab, messageId));
      });
      next = { ...next, chatState: { ...next.chatState, tabs } };
    }
  }
  finishPerformanceStage();
  return next;
}
