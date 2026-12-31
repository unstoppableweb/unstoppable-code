import { retainRemoteControlToolPartMetadata } from '@canopy/protocol/remote-control/shell';
import { createContext, useContext, useEffect, useRef } from 'react';
import { create } from 'zustand';
import type {
  CanopyClient,
  ChatMessageEvent,
  ChatTabSettings,
  PersistChatTabSettingsArgs,
} from '@canopy/app-core';
import type {
  ChatInputDeliveryView,
  ChatSteeringCapabilities,
  RemoteControlChatMessage,
  RemoteControlChatMessageAttachment,
  RemoteControlQueuedMessage,
  RemoteControlChatThinkingLevel,
  RemoteControlChatTurnGroup,
} from '@canopy/protocol/remote-control/shell';
import type { ModelCatalogThinkingLevel } from '@canopy/protocol/models';
import {
  advanceThinkingLevel,
  providerFallbackThinkingLevels,
} from '@canopy/protocol/thinking';
import {
  CLIENT_STORE_ACTIVATE,
  CLIENT_STORE_DISPOSE,
  type ClientStore,
} from '../create-client-store';
import {
  isPersistenceCancellation,
  reportStorePersistenceError,
} from '../client-store-lifecycle';
import { useCanopyClientStore } from '../CanopyClientProvider';
import {
  computeIncrementalTurnGroups,
  createEmptyTurnGroupCache,
  readStructuredChatFailureHeadline,
  type TurnGroupCache,
} from './turn-groups';
import {
  hasAuthoritativeMatch,
  isOptimisticMessage,
  makeOptimisticUserMessage,
  OPTIMISTIC_ID_PREFIX,
  reconcileOptimistic,
  RECONCILE_SKEW_MS,
} from './optimistic';
import {
  CHAT_SEMANTIC_STALE_MS,
  hasChatRepairRequester,
  requestChatRepair,
} from './chat-repair';

export type ChatThreadStatus = 'idle' | 'streaming' | 'error';

const DEFAULT_THINKING_LEVEL: RemoteControlChatThinkingLevel = 'high';

const EMPTY_WAITING_DELEGATION_IDS: readonly string[] = Object.freeze([]);

const PERSIST_DEBOUNCE_MS = 500;

export const CHAT_THREAD_RELEASED_ALLOWANCE = 8;

const optimisticPresence = new WeakMap<
  readonly RemoteControlChatMessage[],
  boolean
>();
const hasOptimisticMessage = (
  messages: readonly RemoteControlChatMessage[],
): boolean => {
  let present = optimisticPresence.get(messages);
  if (present === undefined) {
    present = messages.some(isOptimisticMessage);
    optimisticPresence.set(messages, present);
  }
  return present;
};

const normalizeOptimisticLocalId = (localId: string): string =>
  localId.startsWith(OPTIMISTIC_ID_PREFIX)
    ? localId
    : `${OPTIMISTIC_ID_PREFIX}${localId}`;

export interface ChatRoute {
  readonly scope: 'worktree' | 'standalone' | 'app_advisor';
  readonly workspaceLocalId?: string;
  readonly worktreeLocalId?: string;
}

export interface ChatHydrationOptions {
  readonly residencyGeneration?: number;
  readonly replaceMessages?: boolean;
  readonly hasOlderMessages?: boolean;
  readonly status?: ChatThreadStatus;
  readonly error?: string | null;
  readonly turnActive?: boolean;
  readonly route?: ChatRoute;
  readonly settings?: ChatTabSettings;
  readonly queuedMessages?: readonly RemoteControlQueuedMessage[];
  readonly waitingDelegationIds?: readonly string[];
  readonly inputDelivery?: readonly ChatInputDeliveryView[];
  readonly steeringCapabilities?: ChatSteeringCapabilities;
  readonly turnInterrupted?: boolean;
  readonly transcriptOwner?: object;
}

export interface ChatThreadState {
  readonly chatId: string;
  readonly hasOlderMessages?: boolean;
  readonly historyIncomplete?: true;
  readonly residencyGeneration?: number;
  readonly messages: readonly RemoteControlChatMessage[];
  readonly turnGroups: readonly RemoteControlChatTurnGroup[];
  readonly status: ChatThreadStatus;
  readonly error: string | null;
  readonly turnActive: boolean;
  readonly turnInterrupted?: true;
  readonly queuedMessages: readonly RemoteControlQueuedMessage[];
  readonly waitingDelegationIds: readonly string[];
  readonly inputDelivery?: readonly ChatInputDeliveryView[];
  readonly steeringCapabilities?: ChatSteeringCapabilities;
  readonly lastEventAt?: number;
  readonly planMode: boolean;
  readonly proposalMode: 'optional' | 'required';
  readonly thinkingLevel: RemoteControlChatThinkingLevel;
  readonly pendingPlanExit?: Readonly<Record<string, unknown>>;
  readonly route?: ChatRoute;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function partToolUseId(data: unknown): string | undefined {
  if (!isRecord(data)) return undefined;
  return typeof data.toolUseId === 'string' && data.toolUseId.length > 0
    ? data.toolUseId
    : undefined;
}

export function semanticStalenessSignature(
  thread: ChatThreadState,
): string | null {
  let latestTurnStart = 0;
  for (let index = thread.messages.length - 1; index >= 0; index -= 1) {
    if (thread.messages[index]?.role === 'user') {
      latestTurnStart = index;
      break;
    }
  }

  const completedToolUseIds = new Set<string>();
  const pendingToolUseIds = new Set<string>();
  let anonymousPendingToolUses = 0;
  let openTimer = false;
  for (
    let index = latestTurnStart;
    index < thread.messages.length;
    index += 1
  ) {
    const message = thread.messages[index];
    if (!message) continue;
    for (const part of message.parts ?? []) {
      const toolUseId = partToolUseId(part.data);
      if (part.kind === 'tool_result' && toolUseId) {
        completedToolUseIds.add(toolUseId);
      }
      if (part.kind === 'tool_use') {
        if (
          isRecord(part.data) &&
          Object.prototype.hasOwnProperty.call(part.data, 'result')
        ) {
          if (toolUseId) completedToolUseIds.add(toolUseId);
        } else if (toolUseId) {
          pendingToolUseIds.add(toolUseId);
        } else {
          anonymousPendingToolUses += 1;
        }
      }
      if (part.kind === 'turn_timer' && message.status === 'streaming') {
        openTimer = true;
      }
    }
  }

  const unmatchedToolUses =
    anonymousPendingToolUses +
    Array.from(pendingToolUseIds).filter(
      (toolUseId) => !completedToolUseIds.has(toolUseId),
    ).length;
  if (!openTimer && unmatchedToolUses === 0) return null;
  const lastMessage = thread.messages[thread.messages.length - 1];
  return [
    thread.messages.length,
    lastMessage?.messageId ?? '',
    lastMessage?.updatedAtMs ?? '',
    unmatchedToolUses,
    openTimer ? 1 : 0,
  ].join(':');
}

export interface ChatStoreState {
  readonly threads: Readonly<Record<string, ChatThreadState>>;
  readonly seededSettingsChatIds?: Readonly<Record<string, true>>;
  readonly settingsPersistFailedChatIds?: Readonly<Record<string, true>>;
  retainThread(chatId: string): () => void;
  getResidencyGeneration(chatId: string): number;
  hydrate(
    chatId: string,
    messages: readonly RemoteControlChatMessage[],
    options?: ChatHydrationOptions,
  ): void;
  reset(chatId: string): void;
  claimTranscript(chatId: string, owner: object): void;
  releaseTranscript(chatId: string, owner: object): void;
  ingestMessageEvent(event: ChatMessageEvent): void;
  addOptimisticUserMessage(
    chatId: string,
    args: {
      text: string;
      createdAtMs: number;
      localId?: string;
      attachments?: readonly RemoteControlChatMessageAttachment[];
    },
  ): void;
  bindOptimisticSend(
    chatId: string,
    args: {
      readonly optimisticLocalId: string;
      readonly userMessageId: string;
    },
  ): void;
  rollbackOptimisticSend(
    chatId: string,
    args: { readonly localId: string },
  ): void;
  adoptThread(sourceChatId: string, targetChatId: string): void;
  seedTabSettings(
    chatId: string,
    settings: ChatTabSettings,
    options?: { ifAbsent?: boolean },
  ): void;
  setPlanMode(chatId: string, planMode: boolean): void;
  setProposalMode(chatId: string, proposalMode: 'optional' | 'required'): void;
  setThinkingLevel(chatId: string, level: RemoteControlChatThinkingLevel): void;
  cycleThinkingLevel(
    chatId: string,
    providerType?: string,
    supportedLevels?: readonly ModelCatalogThinkingLevel[],
  ): void;
  setPendingPlanExit(
    chatId: string,
    pendingPlanExit: Readonly<Record<string, unknown>> | undefined,
  ): void;
  flushPersist(chatId: string): void;
  retryPersistSettings(chatId: string): void;
}

export interface ChatStoreOptions {
  readonly report?: (error: unknown) => void;
}

interface UnrefableTimer {
  unref(): void;
}

function isUnrefableTimer(value: unknown): value is UnrefableTimer {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'unref') === 'function'
  );
}

function emptyThread(chatId: string): ChatThreadState {
  return {
    chatId,
    messages: [],
    turnGroups: [],
    status: 'idle',
    error: null,
    turnActive: false,
    queuedMessages: [],
    waitingDelegationIds: EMPTY_WAITING_DELEGATION_IDS,
    lastEventAt: undefined,
    planMode: false,
    proposalMode: 'optional',
    thinkingLevel: DEFAULT_THINKING_LEVEL,
    pendingPlanExit: undefined,
    route: undefined,
  };
}

function sameStringArray(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left === right ||
    (left.length === right.length &&
      left.every((value, index) => value === right[index]))
  );
}

const submission = Symbol('chat-submission');
export interface ChatPromptTiming {
  readonly startedAt: number;
  readonly acknowledgedAt?: number;
}
type PresentedMessage = RemoteControlChatMessage & {
  readonly [submission]?: ChatPromptTiming;
};

export function chatPromptTiming(message: PresentedMessage): ChatPromptTiming {
  return message[submission] ?? { startedAt: message.createdAtMs };
}

function retainMessageMetadata(
  incoming: RemoteControlChatMessage,
  existing: PresentedMessage | undefined,
): RemoteControlChatMessage {
  let withAttachments: PresentedMessage =
    incoming.role === 'user' &&
    existing?.role === 'user' &&
    incoming.attachments === undefined &&
    existing.attachments !== undefined
      ? { ...incoming, attachments: existing.attachments }
      : incoming;
  if (
    incoming.role === 'user' &&
    existing?.role === 'user' &&
    (isOptimisticMessage(existing) || existing[submission] !== undefined)
  ) {
    const timing = chatPromptTiming(existing);
    const retained =
      timing.acknowledgedAt === undefined && !isOptimisticMessage(incoming)
        ? { ...timing, acknowledgedAt: Date.now() }
        : timing;
    if (withAttachments[submission] !== retained) {
      withAttachments = { ...withAttachments, [submission]: retained };
    }
  }
  if (!existing?.parts || !withAttachments.parts) return withAttachments;
  const parts = retainRemoteControlToolPartMetadata(
    existing.parts,
    withAttachments.parts,
  );
  return parts.every((part, index) => part === withAttachments.parts?.[index])
    ? withAttachments
    : { ...withAttachments, parts };
}

function refreshPresentationOrder(
  existing: RemoteControlChatMessage,
  incoming: RemoteControlChatMessage,
): RemoteControlChatMessage {
  return incoming.presentationOrder === undefined ||
    incoming.presentationOrder === existing.presentationOrder
    ? existing
    : { ...existing, presentationOrder: incoming.presentationOrder };
}

function refreshTurnStart(
  existing: RemoteControlChatMessage,
  incoming: RemoteControlChatMessage,
): RemoteControlChatMessage {
  return incoming.continuesTurn === existing.continuesTurn
    ? existing
    : { ...existing, continuesTurn: incoming.continuesTurn };
}

const messageIndexes = new WeakMap<
  readonly RemoteControlChatMessage[],
  ReadonlyMap<string, number>
>();

function indexMessages(
  messages: readonly RemoteControlChatMessage[],
): ReadonlyMap<string, number> {
  let index = messageIndexes.get(messages);
  if (!index) {
    index = new Map(messages.map((message, i) => [message.messageId, i]));
    messageIndexes.set(messages, index);
  }
  return index;
}

let chatBatchDepth = 0;
const pendingChatCommits = new Set<() => void>();

export function batchChatStoreUpdates(callback: () => void): void {
  chatBatchDepth++;
  try {
    callback();
  } finally {
    if (--chatBatchDepth === 0) {
      const commits = Array.from(pendingChatCommits);
      pendingChatCommits.clear();
      for (const commit of commits) commit();
    }
  }
}

function orderMessages(
  messages: readonly RemoteControlChatMessage[],
): RemoteControlChatMessage[] {
  const chronological = messages
    .slice()
    .sort((a, b) => a.createdAtMs - b.createdAtMs);
  const presentationOrdered = messages
    .filter((message) => message.presentationOrder !== undefined)
    .sort(
      (a, b) =>
        (a.presentationOrder ?? 0) - (b.presentationOrder ?? 0) ||
        a.createdAtMs - b.createdAtMs,
    );
  let presentationIndex = 0;
  for (let index = 0; index < chronological.length; index++) {
    if (chronological[index]?.presentationOrder === undefined) continue;
    const orderedMessage = presentationOrdered[presentationIndex++];
    if (orderedMessage !== undefined) chronological[index] = orderedMessage;
  }
  return chronological;
}

function upsertMessage(
  messages: readonly RemoteControlChatMessage[],
  incoming: RemoteControlChatMessage,
  knownIndex?: number,
): RemoteControlChatMessage[] {
  const indexes = indexMessages(messages);
  const index = knownIndex ?? indexes.get(incoming.messageId) ?? -1;
  if (
    index >= 0 &&
    messages[index].createdAtMs === incoming.createdAtMs &&
    messages[index].presentationOrder === incoming.presentationOrder
  ) {
    const next = messages.slice();
    next[index] = retainMessageMetadata(incoming, messages[index]);
    messageIndexes.set(next, indexes);
    return next;
  }
  const next = messages.slice();
  if (index >= 0)
    next[index] = retainMessageMetadata(incoming, messages[index]);
  else next.push(incoming);
  const ordered = orderMessages(next);
  indexMessages(ordered);
  return ordered;
}

export function messageRevision(message: RemoteControlChatMessage): number {
  const frameRevision = message.updatedAtMs ?? message.createdAtMs;
  const timerData = message.parts?.find(
    (part) => part.kind === 'turn_timer',
  )?.data;
  const completedAt =
    typeof timerData === 'object' &&
    timerData !== null &&
    'completedAt' in timerData
      ? timerData.completedAt
      : undefined;
  return typeof completedAt === 'number'
    ? Math.max(frameRevision, completedAt)
    : frameRevision;
}

function supersedesCachedMessage(
  cached: RemoteControlChatMessage,
  incoming: RemoteControlChatMessage,
): boolean {
  const revisionDelta = messageRevision(incoming) - messageRevision(cached);
  return (
    revisionDelta > 0 ||
    (revisionDelta === 0 &&
      ((cached.status === 'streaming' && incoming.status !== 'streaming') ||
        completesCachedReply(cached, incoming)))
  );
}

function completesCachedReply(
  cached: RemoteControlChatMessage,
  incoming: RemoteControlChatMessage,
): boolean {
  return (
    incoming.role === 'assistant' &&
    cached.role === 'assistant' &&
    incoming.status !== 'streaming' &&
    incoming.text.length > cached.text.length &&
    incoming.text.startsWith(cached.text)
  );
}

function isTurnTimerFrame(message: RemoteControlChatMessage): boolean {
  return (
    message.role === 'system' &&
    (message.parts?.some((part) => part.kind === 'turn_timer') ?? false)
  );
}

const TURN_TIMER_ID_SUFFIX = ':turn-timer';

function turnTimerUserMessageId(
  message: RemoteControlChatMessage,
): string | undefined {
  if (!isTurnTimerFrame(message)) return undefined;
  const data = message.parts?.find((part) => part.kind === 'turn_timer')?.data;
  if (isRecord(data) && typeof data.turnId === 'string') {
    return typeof data.userMessageId === 'string' &&
      data.userMessageId.length > 0
      ? data.userMessageId
      : undefined;
  }
  if (!message.messageId.endsWith(TURN_TIMER_ID_SUFFIX)) {
    return undefined;
  }
  const userMessageId = message.messageId.slice(
    0,
    -TURN_TIMER_ID_SUFFIX.length,
  );
  return userMessageId.length > 0 ? userMessageId : undefined;
}

function isAuthoritativeTurnLifecycleFrame(
  message: RemoteControlChatMessage,
): boolean {
  return (
    isTurnTimerFrame(message) ||
    (message.role === 'assistant' &&
      (message.status === 'streaming' || message.status === 'failed'))
  );
}

function isTerminalTurnTimerFrame(message: RemoteControlChatMessage): boolean {
  return (
    isTurnTimerFrame(message) &&
    (message.status === 'complete' ||
      message.status === 'cancelled' ||
      message.status === 'failed')
  );
}

function isNewOrSupersedingMessage(
  existing: RemoteControlChatMessage | undefined,
  incoming: RemoteControlChatMessage,
): boolean {
  return existing === undefined || supersedesCachedMessage(existing, incoming);
}

function deriveStatus(
  prev: ChatThreadState,
  message: RemoteControlChatMessage,
): { status: ChatThreadStatus; error: string | null; turnActive: boolean } {
  if (isTurnTimerFrame(message)) {
    switch (message.status) {
      case 'streaming':
        return { status: 'streaming', error: null, turnActive: true };
      case 'failed':
        return {
          status: 'error',
          error: prev.error ?? 'Agent run failed',
          turnActive: false,
        };
      case 'complete':
      case 'cancelled':
        return prev.status === 'error'
          ? { status: 'error', error: prev.error, turnActive: false }
          : { status: 'idle', error: null, turnActive: false };
      default:
        message.status satisfies never;
        return {
          status: prev.status,
          error: prev.error,
          turnActive: prev.turnActive,
        };
    }
  }
  if (message.role !== 'assistant') {
    return {
      status: prev.status,
      error: prev.error,
      turnActive: prev.turnActive,
    };
  }
  switch (message.status) {
    case 'streaming':
      return { status: 'streaming', error: null, turnActive: prev.turnActive };
    case 'failed':
      return {
        status: 'error',
        error:
          message.text.trim() ||
          readStructuredChatFailureHeadline(message) ||
          'Agent run failed',
        turnActive: prev.turnActive,
      };
    case 'complete':
    case 'cancelled':
      return {
        status: prev.turnActive ? 'streaming' : 'idle',
        error: null,
        turnActive: prev.turnActive,
      };
    default: {
      message.status satisfies never;
      return {
        status: prev.status,
        error: prev.error,
        turnActive: prev.turnActive,
      };
    }
  }
}

export function createChatStore(
  client: CanopyClient,
  options: ChatStoreOptions = {},
): ClientStore<ChatStoreState> {
  const report =
    options.report ??
    ((error: unknown): void =>
      reportStorePersistenceError('chat-settings-persist', error));
  interface ThreadHandle {
    chatId: string;
    live: boolean;
  }

  const interestHandlesByChatId = new Map<string, Set<ThreadHandle>>();
  const residencyGenerations = new Map<string, number>();
  const releasedMru: string[] = [];
  const releasedMruIds = new Set<string>();
  const partialResidents = new Set<string>();
  const protectedResidents = new Set<string>();
  const inFlightPersistCounts = new Map<string, number>();
  const persistEpochs = new Map<string, number>();
  const persistAttempts = new Map<string, number>();
  const externallyReferencedMessageIds = new Map<string, number>();
  const transcriptOwners = new Map<string, object>();
  const heldEchoes = new Map<string, readonly RemoteControlChatMessage[]>();
  let disposed = false;
  let storeLifetime = 0;
  let triggerCleanup: ((chatId: string) => void) | null = null;
  let setSettingsPersistFailed:
    | ((chatId: string, failed: boolean) => void)
    | null = null;

  const bumpResidencyGeneration = (chatId: string): number => {
    const generation = (residencyGenerations.get(chatId) ?? 0) + 1;
    residencyGenerations.set(chatId, generation);
    return generation;
  };

  const threadHasTranscript = (thread: ChatThreadState): boolean =>
    thread.messages.length > 0 || thread.turnGroups.length > 0;

  const addReleasedMru = (chatId: string, front = true): void => {
    partialResidents.delete(chatId);
    protectedResidents.delete(chatId);
    if (releasedMruIds.has(chatId)) {
      const index = releasedMru.indexOf(chatId);
      if (index >= 0) releasedMru.splice(index, 1);
    } else {
      releasedMruIds.add(chatId);
    }
    if (front) releasedMru.unshift(chatId);
    else releasedMru.push(chatId);
  };

  const removeResidencyCandidate = (chatId: string): void => {
    if (releasedMruIds.delete(chatId)) {
      const index = releasedMru.indexOf(chatId);
      if (index >= 0) releasedMru.splice(index, 1);
    }
    partialResidents.delete(chatId);
    protectedResidents.delete(chatId);
  };

  const addExternalReference = (messageId: string): void => {
    externallyReferencedMessageIds.set(
      messageId,
      (externallyReferencedMessageIds.get(messageId) ?? 0) + 1,
    );
  };

  const removeExternalReference = (messageId: string): void => {
    const count = externallyReferencedMessageIds.get(messageId) ?? 0;
    if (count <= 1) externallyReferencedMessageIds.delete(messageId);
    else externallyReferencedMessageIds.set(messageId, count - 1);
  };

  const caches = new Map<string, TurnGroupCache>();
  const cacheFor = (chatId: string): TurnGroupCache => {
    let cache = caches.get(chatId);
    if (!cache) {
      cache = createEmptyTurnGroupCache();
      caches.set(chatId, cache);
    }
    return cache;
  };

  const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const semanticTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let pending: ChatStoreState | undefined;
  const pendingTouchedChatIds = new Set<string>();
  const repairedSemanticSignatures = new Map<string, string>();
  const lastAuthoritativeArrivalAt = new Map<string, number>();

  const scheduleSemanticCheck = (chatId: string): void => {
    const existing = semanticTimers.get(chatId);
    if (existing !== undefined) clearTimeout(existing);
    const current = (pending ?? holder.store?.getState())?.threads[chatId];
    if (!current || semanticStalenessSignature(current) === null) {
      semanticTimers.delete(chatId);
      return;
    }
    const timer = setTimeout(() => {
      semanticTimers.delete(chatId);
      const thread = holder.store?.getState().threads[chatId];
      if (!thread) return;
      const signature = semanticStalenessSignature(thread);
      if (
        signature === null ||
        repairedSemanticSignatures.get(chatId) === signature
      ) {
        return;
      }
      if (!hasChatRepairRequester(client)) {
        scheduleSemanticCheck(chatId);
        return;
      }
      const silentFor =
        Date.now() - (lastAuthoritativeArrivalAt.get(chatId) ?? Date.now());
      if (silentFor < CHAT_SEMANTIC_STALE_MS) {
        scheduleSemanticCheck(chatId);
        return;
      }
      repairedSemanticSignatures.set(chatId, signature);
      const accepted = requestChatRepair(client, {
        chatId,
        scope: thread.route?.scope ?? 'worktree',
        workspaceLocalId: thread.route?.workspaceLocalId,
        worktreeLocalId: thread.route?.worktreeLocalId,
        trigger: 'semantic',
        onDispatchFailure: (): void => {
          if (repairedSemanticSignatures.get(chatId) === signature) {
            repairedSemanticSignatures.delete(chatId);
            scheduleSemanticCheck(chatId);
          }
        },
      });
      if (!accepted) repairedSemanticSignatures.delete(chatId);
    }, CHAT_SEMANTIC_STALE_MS);
    if (isUnrefableTimer(timer)) timer.unref();
    semanticTimers.set(chatId, timer);
  };
  let authoritativeSeq = 0;
  const optimisticRaiseOwners = new Map<
    string,
    {
      localId: string;
      turnUserMessageId: string;
      baselineSeq: number;
      baseline: Pick<ChatThreadState, 'status' | 'error' | 'turnActive'>;
    }
  >();
  const optimisticSendBindings = new Map<
    string,
    { optimisticLocalId: string; userMessageId: string }
  >();
  const earlierSends = new Map<string, Map<string, string>>();
  const putOptimisticOwner = (
    chatId: string,
    owner: {
      localId: string;
      turnUserMessageId: string;
      baselineSeq: number;
      baseline: Pick<ChatThreadState, 'status' | 'error' | 'turnActive'>;
    },
  ): void => {
    const previous = optimisticRaiseOwners.get(chatId);
    if (previous) removeExternalReference(previous.turnUserMessageId);
    optimisticRaiseOwners.set(chatId, owner);
    addExternalReference(owner.turnUserMessageId);
  };
  const updateOptimisticOwnerTurnId = (
    owner: { turnUserMessageId: string },
    messageId: string,
  ): void => {
    if (owner.turnUserMessageId === messageId) return;
    removeExternalReference(owner.turnUserMessageId);
    owner.turnUserMessageId = messageId;
    addExternalReference(messageId);
  };
  const removeOptimisticOwner = (chatId: string): void => {
    const previous = optimisticRaiseOwners.get(chatId);
    if (!previous) return;
    optimisticRaiseOwners.delete(chatId);
    removeExternalReference(previous.turnUserMessageId);
  };
  const putOptimisticBinding = (
    chatId: string,
    binding: { optimisticLocalId: string; userMessageId: string },
  ): void => {
    const previous = optimisticSendBindings.get(chatId);
    if (previous) {
      removeExternalReference(previous.userMessageId);
      if (previous.optimisticLocalId !== binding.optimisticLocalId) {
        const sends = earlierSends.get(chatId) ?? new Map<string, string>();
        sends.set(previous.userMessageId, previous.optimisticLocalId);
        earlierSends.set(chatId, sends);
      }
    }
    optimisticSendBindings.set(chatId, binding);
    addExternalReference(binding.userMessageId);
  };
  const removeOptimisticBinding = (chatId: string): void => {
    const previous = optimisticSendBindings.get(chatId);
    if (!previous) return;
    optimisticSendBindings.delete(chatId);
    removeExternalReference(previous.userMessageId);
  };
  const consumedBindingEchoes = new Map<
    string,
    Array<{ echoId: string; createdAtMs: number }>
  >();
  const pruneConsumedEchoes = (
    entries: Array<{ echoId: string; createdAtMs: number }>,
  ): Array<{ echoId: string; createdAtMs: number }> => {
    const newest = entries.reduce(
      (max, entry) => Math.max(max, entry.createdAtMs),
      0,
    );
    const cutoff = newest - RECONCILE_SKEW_MS * 10;
    return entries.filter((entry) => entry.createdAtMs >= cutoff);
  };
  const rememberConsumedEcho = (
    chatId: string,
    echo: { messageId: string; createdAtMs: number },
  ): void => {
    const entries = consumedBindingEchoes.get(chatId) ?? [];
    entries.push({ echoId: echo.messageId, createdAtMs: echo.createdAtMs });
    consumedBindingEchoes.set(chatId, pruneConsumedEchoes(entries));
  };
  const consumedEchoIdsFor = (chatId: string): ReadonlySet<string> | null => {
    const entries = consumedBindingEchoes.get(chatId);
    if (!entries?.length) return null;
    return new Set(entries.map((entry) => entry.echoId));
  };
  const withoutConsumedEchoes = (
    chatId: string,
    messages: readonly RemoteControlChatMessage[],
    alsoExclude?: RemoteControlChatMessage,
  ): readonly RemoteControlChatMessage[] => {
    const consumed = consumedEchoIdsFor(chatId);
    if (!consumed && alsoExclude === undefined) return messages;
    return messages.filter(
      (message) => message !== alsoExclude && !consumed?.has(message.messageId),
    );
  };
  const holder: { store: ClientStore<ChatStoreState> | null } = {
    store: null,
  };
  const doPersist = (chatId: string): void => {
    if (disposed) return;
    const thread = holder.store?.getState().threads[chatId];
    if (!thread) {
      return;
    }
    const args: PersistChatTabSettingsArgs = {
      chatId,
      scope: thread.route?.scope,
      workspaceLocalId: thread.route?.workspaceLocalId,
      worktreeLocalId: thread.route?.worktreeLocalId,
      settings: {
        planMode: thread.planMode,
        proposalMode: thread.proposalMode,
        thinkingLevel: thread.thinkingLevel,
        pendingPlanExit: thread.pendingPlanExit,
      },
    };
    const lifetime = storeLifetime;
    const persistEpoch = persistEpochs.get(chatId) ?? 0;
    const attempt = (persistAttempts.get(chatId) ?? 0) + 1;
    persistAttempts.set(chatId, attempt);
    inFlightPersistCounts.set(
      chatId,
      (inFlightPersistCounts.get(chatId) ?? 0) + 1,
    );
    const settled = (failure?: { readonly error: unknown }): void => {
      if (
        disposed ||
        lifetime !== storeLifetime ||
        persistEpoch !== (persistEpochs.get(chatId) ?? 0)
      ) {
        return;
      }
      const count = inFlightPersistCounts.get(chatId) ?? 0;
      if (count <= 1) inFlightPersistCounts.delete(chatId);
      else inFlightPersistCounts.set(chatId, count - 1);
      const cancelled =
        failure !== undefined &&
        (args.workspaceLocalId === undefined ||
          isPersistenceCancellation(failure.error));
      if (failure && !cancelled) {
        try {
          report(failure.error);
        } catch {}
      }
      if (!cancelled && attempt === persistAttempts.get(chatId)) {
        setSettingsPersistFailed?.(chatId, failure !== undefined);
      } else {
        triggerCleanup?.(chatId);
      }
    };
    try {
      const persist = client.command('chat.persistTabSettings', args);
      void Promise.resolve(persist).then(
        () => settled(),
        (error: unknown) => settled({ error }),
      );
    } catch (error: unknown) {
      settled({ error });
    }
  };

  const cancelPersist = (chatId: string): void => {
    const timer = persistTimers.get(chatId);
    if (timer !== undefined) {
      clearTimeout(timer);
      persistTimers.delete(chatId);
    }
  };

  const schedulePersist = (chatId: string): void => {
    cancelPersist(chatId);
    const timer = setTimeout(() => {
      persistTimers.delete(chatId);
      doPersist(chatId);
    }, PERSIST_DEBOUNCE_MS);
    persistTimers.set(chatId, timer);
  };

  const store: ClientStore<ChatStoreState> = create<ChatStoreState>(
    (rawSet, get) => {
      const isRetained = (chatId: string): boolean =>
        (interestHandlesByChatId.get(chatId)?.size ?? 0) > 0;

      const isEligibleForEviction = (
        state: ChatStoreState,
        chatId: string,
      ): boolean => {
        const thread = state.threads[chatId];
        if (
          !thread ||
          isRetained(chatId) ||
          thread.status === 'streaming' ||
          thread.turnActive ||
          thread.queuedMessages.length > 0 ||
          optimisticRaiseOwners.has(chatId) ||
          optimisticSendBindings.has(chatId) ||
          hasOptimisticMessage(thread.messages) ||
          persistTimers.has(chatId) ||
          (inFlightPersistCounts.get(chatId) ?? 0) > 0
        ) {
          return false;
        }
        if (externallyReferencedMessageIds.size === 0) return true;
        const index = indexMessages(thread.messages);
        for (const messageId of Array.from(
          externallyReferencedMessageIds.keys(),
        )) {
          if (index.has(messageId)) return false;
        }
        return true;
      };

      const applyThreadGenerations = (
        state: ChatStoreState,
        chatIds: readonly string[],
      ): ChatStoreState => {
        let threads: Record<string, ChatThreadState> | null = null;
        for (const chatId of chatIds) {
          const generation = residencyGenerations.get(chatId) ?? 0;
          const thread = (threads ?? state.threads)[chatId];
          if (
            thread &&
            generation > 0 &&
            thread.residencyGeneration !== generation
          ) {
            threads ??= { ...state.threads };
            threads[chatId] = { ...thread, residencyGeneration: generation };
          }
        }
        return threads ? { ...state, threads } : state;
      };

      const noteResidencyMutation = (
        previous: ChatStoreState,
        next: ChatStoreState,
        chatIds: readonly string[],
      ): void => {
        for (const chatId of chatIds) {
          const thread = next.threads[chatId];
          if (!thread) {
            removeResidencyCandidate(chatId);
          } else if (isRetained(chatId)) {
            removeResidencyCandidate(chatId);
          } else if (!previous.threads[chatId]) {
            addReleasedMru(chatId);
          } else if (
            !releasedMruIds.has(chatId) &&
            threadHasTranscript(thread)
          ) {
            partialResidents.add(chatId);
          }
        }
      };

      const cleanupEvictedThreads = (state: ChatStoreState): ChatStoreState => {
        if (disposed) return state;
        if (
          releasedMru.length <= CHAT_THREAD_RELEASED_ALLOWANCE &&
          partialResidents.size === 0 &&
          protectedResidents.size === 0
        ) {
          return state;
        }

        let nextState = state;
        let threads: Record<string, ChatThreadState> | null = null;
        const stateThread = (chatId: string): ChatThreadState | undefined =>
          (threads ?? nextState.threads)[chatId];
        const evict = (chatId: string): void => {
          const thread = stateThread(chatId);
          if (!thread || !threadHasTranscript(thread)) return;
          const generation = bumpResidencyGeneration(chatId);
          const semanticTimer = semanticTimers.get(chatId);
          if (semanticTimer !== undefined) clearTimeout(semanticTimer);
          semanticTimers.delete(chatId);
          repairedSemanticSignatures.delete(chatId);
          lastAuthoritativeArrivalAt.delete(chatId);
          consumedBindingEchoes.delete(chatId);
          caches.delete(chatId);
          threads ??= { ...nextState.threads };
          threads[chatId] = {
            ...thread,
            messages: [],
            turnGroups: [],
            historyIncomplete: true,
            residencyGeneration: generation,
          };
        };

        const priorMru = releasedMru.slice();
        releasedMru.length = 0;
        releasedMruIds.clear();
        let eligibleResidents = 0;
        for (const chatId of priorMru) {
          const thread = stateThread(chatId);
          if (!thread || isRetained(chatId) || !threadHasTranscript(thread)) {
            protectedResidents.delete(chatId);
            continue;
          }
          if (!isEligibleForEviction(nextState, chatId)) {
            releasedMru.push(chatId);
            releasedMruIds.add(chatId);
            protectedResidents.add(chatId);
            continue;
          }
          if (eligibleResidents < CHAT_THREAD_RELEASED_ALLOWANCE) {
            eligibleResidents += 1;
            releasedMru.push(chatId);
            releasedMruIds.add(chatId);
            protectedResidents.delete(chatId);
            continue;
          }
          evict(chatId);
          protectedResidents.delete(chatId);
          partialResidents.delete(chatId);
        }

        for (const chatId of Array.from(partialResidents)) {
          const thread = stateThread(chatId);
          if (!thread || isRetained(chatId) || !threadHasTranscript(thread)) {
            partialResidents.delete(chatId);
            protectedResidents.delete(chatId);
            continue;
          }
          if (!isEligibleForEviction(nextState, chatId)) {
            protectedResidents.add(chatId);
            continue;
          }
          evict(chatId);
          partialResidents.delete(chatId);
          protectedResidents.delete(chatId);
        }

        if (threads) nextState = { ...nextState, threads };
        return nextState;
      };

      const processUpdate = (
        previous: ChatStoreState,
        next: ChatStoreState,
        touchedChatIds: readonly string[],
      ): ChatStoreState => {
        if (disposed) return next;
        const withGenerations = applyThreadGenerations(next, touchedChatIds);
        noteResidencyMutation(previous, withGenerations, touchedChatIds);
        for (const chatId of touchedChatIds) {
          if (!releasedMruIds.has(chatId) && !partialResidents.has(chatId)) {
            continue;
          }
          if (isEligibleForEviction(withGenerations, chatId)) {
            protectedResidents.delete(chatId);
          } else {
            protectedResidents.add(chatId);
          }
        }
        return cleanupEvictedThreads(withGenerations);
      };

      const commit = (): void => {
        const next = pending;
        pending = undefined;
        if (next) {
          const touched = Array.from(pendingTouchedChatIds).reverse();
          pendingTouchedChatIds.clear();
          rawSet(processUpdate(get(), next, touched));
        }
      };
      const set = (
        update: (state: ChatStoreState) => Partial<ChatStoreState>,
        touchedChatIds: readonly string[] = [],
      ): void => {
        if (chatBatchDepth === 0) {
          const previous = get();
          const patch = update(previous);
          const next =
            patch === previous ? previous : { ...previous, ...patch };
          rawSet(processUpdate(previous, next, touchedChatIds));
          return;
        }
        const previous = pending ?? get();
        const patch = update(previous);
        pending = patch === previous ? previous : { ...previous, ...patch };
        for (const chatId of touchedChatIds) pendingTouchedChatIds.add(chatId);
        pendingChatCommits.add(commit);
      };
      const patchThread = (
        chatId: string,
        patch: Partial<ChatThreadState>,
        markSettingsSeeded = false,
      ): void => {
        set(
          (state) => {
            const prev = state.threads[chatId] ?? emptyThread(chatId);
            return {
              threads: { ...state.threads, [chatId]: { ...prev, ...patch } },
              ...(markSettingsSeeded
                ? {
                    seededSettingsChatIds: {
                      ...(state.seededSettingsChatIds ?? {}),
                      [chatId]: true as const,
                    },
                  }
                : {}),
            };
          },
          [chatId],
        );
      };

      triggerCleanup = (chatId): void => {
        set((state) => state, [chatId]);
      };
      setSettingsPersistFailed = (chatId, failed): void => {
        set(
          (state) => {
            if (
              (state.settingsPersistFailedChatIds?.[chatId] === true) ===
              failed
            ) {
              return state;
            }
            const settingsPersistFailedChatIds = {
              ...(state.settingsPersistFailedChatIds ?? {}),
            };
            if (failed) settingsPersistFailedChatIds[chatId] = true;
            else delete settingsPersistFailedChatIds[chatId];
            return { settingsPersistFailedChatIds };
          },
          [chatId],
        );
      };

      return {
        threads: {},
        seededSettingsChatIds: {},
        settingsPersistFailedChatIds: {},

        retainThread(chatId): () => void {
          if (disposed) return (): void => {};
          const handle: ThreadHandle = { chatId, live: true };
          const handles =
            interestHandlesByChatId.get(chatId) ?? new Set<ThreadHandle>();
          handles.add(handle);
          interestHandlesByChatId.set(chatId, handles);
          removeResidencyCandidate(chatId);
          return (): void => {
            if (!handle.live) return;
            handle.live = false;
            if (disposed) return;
            const currentHandles = interestHandlesByChatId.get(handle.chatId);
            currentHandles?.delete(handle);
            if (currentHandles?.size === 0) {
              interestHandlesByChatId.delete(handle.chatId);
              const current = pending ?? holder.store?.getState() ?? get();
              const thread = current.threads[handle.chatId];
              if (thread && threadHasTranscript(thread)) {
                addReleasedMru(handle.chatId);
              }
            }
            set((state) => state, [handle.chatId]);
          };
        },

        getResidencyGeneration(chatId): number {
          return residencyGenerations.get(chatId) ?? 0;
        },

        hydrate(chatId, messages, options): void {
          const arrivalSeq = ++authoritativeSeq;
          let authoritativeContentChanged = false;
          const hasStaleGeneration =
            options?.residencyGeneration !== undefined &&
            options.residencyGeneration !==
              (residencyGenerations.get(chatId) ?? 0);
          const claim = transcriptOwners.get(chatId);
          const claimedElsewhere =
            claim !== undefined && claim !== options?.transcriptOwner;
          const fenceTranscript =
            claimedElsewhere || (hasStaleGeneration && !isRetained(chatId));
          const hydrationMessages = fenceTranscript ? [] : messages;
          const replaceMessages = fenceTranscript
            ? false
            : options?.replaceMessages;
          const clearsIncompleteHistory =
            !hasStaleGeneration &&
            !claimedElsewhere &&
            (messages.length > 0 || options?.replaceMessages === true);
          set(
            (state) => {
              const byId = new Map<string, RemoteControlChatMessage>();
              for (const message of hydrationMessages) {
                byId.set(
                  message.messageId,
                  retainMessageMetadata(message, byId.get(message.messageId)),
                );
              }
              const prev = state.threads[chatId] ?? emptyThread(chatId);
              const previousById = new Map(
                prev.messages.map((message) => [message.messageId, message]),
              );
              const owner = optimisticRaiseOwners.get(chatId);
              const ownedOptimistic = owner
                ? prev.messages.find(
                    (message) =>
                      message.messageId === owner.localId &&
                      isOptimisticMessage(message),
                  )
                : undefined;
              const binding = optimisticSendBindings.get(chatId);
              const sends = earlierSends.get(chatId);
              const incoming = Array.from(byId.values()).map((message) => {
                const previous =
                  previousById.get(message.messageId) ??
                  previousById.get(sends?.get(message.messageId) ?? '') ??
                  (message.role === 'user' &&
                  binding?.userMessageId === message.messageId
                    ? previousById.get(binding.optimisticLocalId)
                    : message.role === 'user' &&
                        message.attachments === undefined
                      ? prev.messages.find(
                          (candidate) =>
                            isOptimisticMessage(candidate) &&
                            hasAuthoritativeMatch(
                              withoutConsumedEchoes(chatId, [message]),
                              candidate,
                            ),
                        )
                      : undefined);
                return retainMessageMetadata(message, previous);
              });
              const authoritativeIncoming = incoming.filter(
                (message) => !isOptimisticMessage(message),
              );
              const boundEcho = binding
                ? authoritativeIncoming.find(
                    (message) =>
                      message.role === 'user' &&
                      message.messageId === binding.userMessageId,
                  )
                : undefined;
              if (binding && boundEcho) {
                removeOptimisticBinding(chatId);
                rememberConsumedEcho(chatId, boundEcho);
              }
              const echoedSends = new Set<string>();
              for (const message of sends ? authoritativeIncoming : []) {
                const localId = sends?.get(message.messageId);
                if (localId === undefined) continue;
                echoedSends.add(localId);
                sends?.delete(message.messageId);
                rememberConsumedEcho(chatId, message);
              }
              const textMatchCandidates = withoutConsumedEchoes(
                chatId,
                authoritativeIncoming,
                boundEcho,
              );
              const reconcilesOwnedOptimistic =
                ownedOptimistic !== undefined &&
                hasAuthoritativeMatch(textMatchCandidates, ownedOptimistic);
              const authoritativeEcho = reconcilesOwnedOptimistic
                ? textMatchCandidates.find((message) =>
                    hasAuthoritativeMatch([message], ownedOptimistic),
                  )
                : undefined;
              if (
                owner &&
                boundEcho &&
                binding?.optimisticLocalId === owner.localId
              ) {
                updateOptimisticOwnerTurnId(owner, boundEcho.messageId);
              } else if (owner && authoritativeEcho) {
                updateOptimisticOwnerTurnId(owner, authoritativeEcho.messageId);
              }
              if (owner?.turnUserMessageId.startsWith(OPTIMISTIC_ID_PREFIX)) {
                const streamingTimers = authoritativeIncoming
                  .filter(
                    (message) =>
                      message.status === 'streaming' &&
                      turnTimerUserMessageId(message) !== undefined &&
                      isNewOrSupersedingMessage(
                        previousById.get(message.messageId),
                        message,
                      ),
                  )
                  .sort((a, b) => messageRevision(a) - messageRevision(b));
                const newestStreamingTimer =
                  streamingTimers[streamingTimers.length - 1];
                const timerUserMessageId = newestStreamingTimer
                  ? turnTimerUserMessageId(newestStreamingTimer)
                  : undefined;
                if (timerUserMessageId) {
                  updateOptimisticOwnerTurnId(owner, timerUserMessageId);
                }
              }
              const endsOwnedTurn = authoritativeIncoming.some(
                (message) =>
                  isNewOrSupersedingMessage(
                    previousById.get(message.messageId),
                    message,
                  ) &&
                  ((isTerminalTurnTimerFrame(message) &&
                    turnTimerUserMessageId(message) ===
                      owner?.turnUserMessageId) ||
                    (message.role === 'assistant' &&
                      message.status === 'failed')),
              );
              const suppliesAuthoritativeRuntimeState =
                options?.status !== undefined ||
                options?.error !== undefined ||
                options?.turnActive !== undefined;
              const retained = prev.messages.filter(
                (message) =>
                  !isOptimisticMessage(message) ||
                  (!echoedSends.has(message.messageId) &&
                    !hasAuthoritativeMatch(textMatchCandidates, message) &&
                    !(
                      boundEcho !== undefined &&
                      message.messageId === binding?.optimisticLocalId
                    )),
              );
              const mergedById = new Map(
                retained.map((message) => [message.messageId, message]),
              );
              const retainedUserIdByClientRequestId = new Map<string, string>();
              for (const message of retained) {
                if (
                  message.role === 'user' &&
                  !isOptimisticMessage(message) &&
                  message.clientRequestId !== undefined
                ) {
                  retainedUserIdByClientRequestId.set(
                    message.clientRequestId,
                    message.messageId,
                  );
                }
              }
              const replacements: RemoteControlChatMessage[] = [];
              for (const message of incoming) {
                const existing = mergedById.get(message.messageId);
                if (!existing) {
                  const echoId =
                    message.role === 'user' &&
                    !isOptimisticMessage(message) &&
                    message.clientRequestId !== undefined
                      ? retainedUserIdByClientRequestId.get(
                          message.clientRequestId,
                        )
                      : undefined;
                  const withAttachments = retainMessageMetadata(
                    message,
                    echoId === undefined ? undefined : mergedById.get(echoId),
                  );
                  if (echoId !== undefined && echoId !== message.messageId) {
                    mergedById.delete(echoId);
                  }
                  mergedById.set(message.messageId, withAttachments);
                } else if (supersedesCachedMessage(existing, message)) {
                  mergedById.set(
                    message.messageId,
                    retainMessageMetadata(message, existing),
                  );
                  if (
                    messageRevision(message) >=
                    (prev.lastEventAt ?? Number.NEGATIVE_INFINITY)
                  ) {
                    replacements.push(message);
                  }
                } else if (
                  messageRevision(message) === messageRevision(existing)
                ) {
                  mergedById.set(
                    message.messageId,
                    refreshTurnStart(
                      refreshPresentationOrder(
                        retainMessageMetadata(existing, message),
                        message,
                      ),
                      message,
                    ),
                  );
                }
              }
              const merged = replaceMessages
                ? incoming.map((message) =>
                    retainMessageMetadata(
                      message,
                      mergedById.get(message.messageId),
                    ),
                  )
                : Array.from(mergedById.values());
              const supersededOptimisticId =
                binding !== undefined &&
                (options?.queuedMessages ?? []).some(
                  (message) =>
                    message.supersedesUserMessageId === binding.userMessageId,
                )
                  ? binding.optimisticLocalId
                  : undefined;
              if (supersededOptimisticId !== undefined) {
                removeOptimisticBinding(chatId);
              }
              const shown =
                supersededOptimisticId === undefined
                  ? merged
                  : merged.filter(
                      (message) => message.messageId !== supersededOptimisticId,
                    );
              const withHeldEchoes = (): RemoteControlChatMessage[] => {
                const announced = new Set(
                  prev.queuedMessages.flatMap(
                    (message) => message.supersedesUserMessageId ?? [],
                  ),
                );
                const stillQueued = new Set(
                  (options?.queuedMessages ?? prev.queuedMessages).flatMap(
                    (message) => message.supersedesUserMessageId ?? [],
                  ),
                );
                const echoes = claimedElsewhere
                  ? messages.filter(
                      (message) =>
                        message.role === 'user' &&
                        announced.has(message.messageId) &&
                        !stillQueued.has(message.messageId),
                    )
                  : [];
                const ownerIds = new Set(
                  hydrationMessages.map((message) => message.messageId),
                );
                const wasHeld = heldEchoes.get(chatId) ?? [];
                const echoIds = new Set(
                  [...wasHeld, ...echoes].map((echo) => echo.messageId),
                );
                const words = (text: string): string =>
                  text.replace(/\s+/g, '');
                const landed = (echo: RemoteControlChatMessage): boolean =>
                  ownerIds.has(echo.messageId) ||
                  shown.some(
                    (message) =>
                      !echoIds.has(message.messageId) &&
                      message.role === 'user' &&
                      !isOptimisticMessage(message) &&
                      words(message.text) === words(echo.text) &&
                      message.createdAtMs >=
                        echo.createdAtMs - RECONCILE_SKEW_MS,
                  );
                const held = [...echoes, ...wasHeld].filter(
                  (echo, index, all) =>
                    all.findIndex(
                      (each) => each.messageId === echo.messageId,
                    ) === index && !landed(echo),
                );
                if (held.length > 0) heldEchoes.set(chatId, held);
                else heldEchoes.delete(chatId);
                return [
                  ...held.reduce(
                    (rows, echo) => reconcileOptimistic(rows, echo),
                    shown.filter(
                      (message) =>
                        !echoIds.has(message.messageId) ||
                        ownerIds.has(message.messageId),
                    ),
                  ),
                  ...held,
                ];
              };
              const ordered = orderMessages(
                claimedElsewhere || heldEchoes.has(chatId)
                  ? withHeldEchoes()
                  : shown,
              );
              const messagesUnchanged =
                ordered.length === prev.messages.length &&
                ordered.every(
                  (message, index) => message === prev.messages[index],
                );
              authoritativeContentChanged =
                state.threads[chatId] === undefined || !messagesUnchanged;
              let hydratedState = prev;
              const lifecycleAdditions = owner
                ? authoritativeIncoming.filter(
                    (message) =>
                      ((isTurnTimerFrame(message) &&
                        turnTimerUserMessageId(message) ===
                          owner.turnUserMessageId) ||
                        (message.role === 'assistant' &&
                          message.status === 'failed')) &&
                      isNewOrSupersedingMessage(
                        previousById.get(message.messageId),
                        message,
                      ) &&
                      !replacements.includes(message),
                  )
                : [];
              const runtimeFrames = [...replacements, ...lifecycleAdditions]
                .filter(
                  (message) =>
                    !owner ||
                    !isTurnTimerFrame(message) ||
                    turnTimerUserMessageId(message) === owner.turnUserMessageId,
                )
                .sort((a, b) => messageRevision(a) - messageRevision(b));
              for (const message of runtimeFrames) {
                hydratedState = {
                  ...hydratedState,
                  ...deriveStatus(hydratedState, message),
                };
              }
              let hostActivityStatus = hydratedState.status;
              if (
                options?.turnActive !== undefined &&
                hydratedState.status !== 'error'
              ) {
                hostActivityStatus = options.turnActive ? 'streaming' : 'idle';
              }
              const status = options?.status ?? hostActivityStatus;
              const error =
                options?.status !== undefined
                  ? (options.error ?? null)
                  : (options?.error ?? hydratedState.error);
              const turnActive =
                options?.turnActive ?? hydratedState.turnActive;
              if (
                owner &&
                arrivalSeq > owner.baselineSeq &&
                (endsOwnedTurn || suppliesAuthoritativeRuntimeState)
              ) {
                removeOptimisticOwner(chatId);
              }
              const supersededOwner =
                supersededOptimisticId === undefined
                  ? undefined
                  : optimisticRaiseOwners.get(chatId);
              const supersededBaseline =
                supersededOwner !== undefined &&
                supersededOwner.localId === supersededOptimisticId
                  ? supersededOwner.baseline
                  : undefined;
              if (supersededBaseline !== undefined) {
                removeOptimisticOwner(chatId);
              }
              const queuedMessages =
                options?.queuedMessages ?? prev.queuedMessages;
              const requestedWaitingDelegationIds =
                options?.waitingDelegationIds;
              const waitingDelegationIds =
                requestedWaitingDelegationIds === undefined ||
                sameStringArray(
                  prev.waitingDelegationIds,
                  requestedWaitingDelegationIds,
                )
                  ? prev.waitingDelegationIds
                  : requestedWaitingDelegationIds;
              const inputDelivery =
                options?.inputDelivery ?? prev.inputDelivery;
              const steeringCapabilities =
                options !== undefined &&
                Object.prototype.hasOwnProperty.call(
                  options,
                  'steeringCapabilities',
                )
                  ? options.steeringCapabilities
                  : prev.steeringCapabilities;
              const route = options?.route
                ? prev.route &&
                  prev.route.scope === options.route.scope &&
                  prev.route.workspaceLocalId ===
                    options.route.workspaceLocalId &&
                  prev.route.worktreeLocalId === options.route.worktreeLocalId
                  ? prev.route
                  : options.route
                : prev.route;
              const planMode = options?.settings?.planMode ?? prev.planMode;
              const proposalMode =
                options?.settings?.proposalMode ?? prev.proposalMode;
              const thinkingLevel =
                options?.settings?.thinkingLevel ?? prev.thinkingLevel;
              const pendingPlanExit = options?.settings
                ? options.settings.pendingPlanExit
                : prev.pendingPlanExit;
              const turnInterrupted =
                options?.turnInterrupted ?? prev.turnInterrupted === true;
              const hasOlderMessages = fenceTranscript
                ? prev.hasOlderMessages
                : (options?.hasOlderMessages ?? prev.hasOlderMessages);

              if (
                messagesUnchanged &&
                hasOlderMessages === prev.hasOlderMessages &&
                status === prev.status &&
                error === prev.error &&
                turnActive === prev.turnActive &&
                queuedMessages === prev.queuedMessages &&
                waitingDelegationIds === prev.waitingDelegationIds &&
                inputDelivery === prev.inputDelivery &&
                steeringCapabilities === prev.steeringCapabilities &&
                route === prev.route &&
                planMode === prev.planMode &&
                proposalMode === prev.proposalMode &&
                thinkingLevel === prev.thinkingLevel &&
                pendingPlanExit === prev.pendingPlanExit &&
                turnInterrupted === (prev.turnInterrupted === true) &&
                (!clearsIncompleteHistory || prev.historyIncomplete !== true)
              ) {
                return state;
              }

              let turnGroups = prev.turnGroups;
              if (!messagesUnchanged || turnActive !== prev.turnActive) {
                const cache = cacheFor(chatId);
                if (!messagesUnchanged) {
                  cache.chatId = '';
                  cache.completedGroups = new Map();
                }
                turnGroups = computeIncrementalTurnGroups(
                  chatId,
                  messagesUnchanged ? prev.messages : ordered,
                  cache,
                  turnActive,
                );
              }
              const {
                historyIncomplete: previousHistoryIncomplete,
                ...completeHistoryPrev
              } = prev;
              const threadBase = clearsIncompleteHistory
                ? completeHistoryPrev
                : prev;
              const thread: ChatThreadState = {
                ...threadBase,
                messages: messagesUnchanged ? prev.messages : ordered,
                hasOlderMessages,
                turnGroups,
                status,
                error,
                turnActive,
                queuedMessages,
                waitingDelegationIds,
                inputDelivery,
                steeringCapabilities,
                route,
                planMode,
                proposalMode,
                thinkingLevel,
                pendingPlanExit,
                turnInterrupted: turnInterrupted ? true : undefined,
                ...(!clearsIncompleteHistory &&
                previousHistoryIncomplete === true
                  ? { historyIncomplete: true as const }
                  : {}),
                ...(supersededBaseline ?? {}),
              };
              return { threads: { ...state.threads, [chatId]: thread } };
            },
            [chatId],
          );
          if (authoritativeContentChanged) {
            const currentThread = holder.store?.getState().threads[chatId];
            if (
              currentThread?.historyIncomplete === true &&
              !threadHasTranscript(currentThread)
            ) {
              lastAuthoritativeArrivalAt.delete(chatId);
            } else {
              lastAuthoritativeArrivalAt.set(chatId, Date.now());
            }
            scheduleSemanticCheck(chatId);
          }
        },

        claimTranscript(chatId, owner): void {
          transcriptOwners.set(chatId, owner);
        },

        releaseTranscript(chatId, owner): void {
          if (transcriptOwners.get(chatId) !== owner) return;
          transcriptOwners.delete(chatId);
          heldEchoes.delete(chatId);
        },

        reset(chatId): void {
          consumedBindingEchoes.delete(chatId);
          earlierSends.delete(chatId);
          heldEchoes.delete(chatId);
          cancelPersist(chatId);
          persistEpochs.set(chatId, (persistEpochs.get(chatId) ?? 0) + 1);
          inFlightPersistCounts.delete(chatId);
          persistAttempts.delete(chatId);
          bumpResidencyGeneration(chatId);
          removeResidencyCandidate(chatId);
          caches.delete(chatId);
          removeOptimisticOwner(chatId);
          removeOptimisticBinding(chatId);
          const semanticTimer = semanticTimers.get(chatId);
          if (semanticTimer !== undefined) clearTimeout(semanticTimer);
          semanticTimers.delete(chatId);
          repairedSemanticSignatures.delete(chatId);
          lastAuthoritativeArrivalAt.delete(chatId);
          set(
            (state) => {
              const hasThread = chatId in state.threads;
              const hasSeededSettings =
                state.seededSettingsChatIds?.[chatId] === true;
              const hasPersistFailure =
                state.settingsPersistFailedChatIds?.[chatId] === true;
              if (!hasThread && !hasSeededSettings && !hasPersistFailure) {
                return state;
              }
              const threads = { ...state.threads };
              delete threads[chatId];
              const seededSettingsChatIds = {
                ...(state.seededSettingsChatIds ?? {}),
              };
              delete seededSettingsChatIds[chatId];
              const settingsPersistFailedChatIds = {
                ...(state.settingsPersistFailedChatIds ?? {}),
              };
              delete settingsPersistFailedChatIds[chatId];
              return {
                threads,
                seededSettingsChatIds,
                settingsPersistFailedChatIds,
              };
            },
            [chatId],
          );
        },

        ingestMessageEvent(event): void {
          if (transcriptOwners.has(event.chatId)) return;
          const isAuthoritative = !isOptimisticMessage(event.message);
          if (isAuthoritative) {
            lastAuthoritativeArrivalAt.set(event.chatId, Date.now());
          }
          const arrivalSeq = isAuthoritative
            ? ++authoritativeSeq
            : authoritativeSeq;
          set(
            (state) => {
              const { chatId } = event;
              const prev = state.threads[chatId] ?? emptyThread(chatId);
              const attachmentBinding = optimisticSendBindings.get(chatId);
              const attachmentSource =
                event.message.role === 'user' &&
                (event.message.attachments === undefined ||
                  attachmentBinding?.userMessageId === event.message.messageId)
                  ? prev.messages.find(
                      (candidate) =>
                        candidate.messageId === event.message.messageId ||
                        (attachmentBinding?.userMessageId ===
                        event.message.messageId
                          ? candidate.messageId ===
                            attachmentBinding.optimisticLocalId
                          : isOptimisticMessage(candidate) &&
                            hasAuthoritativeMatch(
                              withoutConsumedEchoes(chatId, [event.message]),
                              candidate,
                            )),
                    )
                  : undefined;
              const message = retainMessageMetadata(
                event.message,
                attachmentSource,
              );
              const existingMessageIndex =
                indexMessages(prev.messages).get(message.messageId) ?? -1;
              const existingMessage =
                existingMessageIndex >= 0
                  ? prev.messages[existingMessageIndex]
                  : undefined;
              const owner = optimisticRaiseOwners.get(chatId);
              const ownedIndex = owner
                ? indexMessages(prev.messages).get(owner.localId)
                : undefined;
              const ownedMessage =
                ownedIndex === undefined
                  ? undefined
                  : prev.messages[ownedIndex];
              const ownedOptimistic =
                ownedMessage && isOptimisticMessage(ownedMessage)
                  ? ownedMessage
                  : undefined;
              if (
                owner?.turnUserMessageId.startsWith(OPTIMISTIC_ID_PREFIX) &&
                message.status === 'streaming' &&
                isNewOrSupersedingMessage(existingMessage, message)
              ) {
                const timerUserMessageId = turnTimerUserMessageId(message);
                if (timerUserMessageId) {
                  updateOptimisticOwnerTurnId(owner, timerUserMessageId);
                }
              }
              const advancesTurnLifecycle =
                isAuthoritative &&
                isAuthoritativeTurnLifecycleFrame(message) &&
                isNewOrSupersedingMessage(existingMessage, message) &&
                (!isTurnTimerFrame(message) ||
                  owner === undefined ||
                  turnTimerUserMessageId(message) === owner.turnUserMessageId);
              const requestDuplicateIndex =
                message.role === 'user' &&
                !isOptimisticMessage(message) &&
                message.clientRequestId !== undefined &&
                existingMessageIndex < 0
                  ? prev.messages.findIndex(
                      (candidate) =>
                        candidate.role === 'user' &&
                        !isOptimisticMessage(candidate) &&
                        candidate.clientRequestId === message.clientRequestId,
                    )
                  : -1;
              let messages =
                requestDuplicateIndex >= 0
                  ? upsertMessage(
                      prev.messages,
                      retainMessageMetadata(
                        prev.messages[requestDuplicateIndex],
                        message,
                      ),
                      requestDuplicateIndex,
                    )
                  : upsertMessage(prev.messages, message, existingMessageIndex);
              if (isAuthoritative && message.role === 'user') {
                const binding = optimisticSendBindings.get(chatId);
                const consumesBinding =
                  binding !== undefined &&
                  message.role === 'user' &&
                  message.messageId === binding.userMessageId;
                if (consumesBinding) {
                  removeOptimisticBinding(chatId);
                  rememberConsumedEcho(chatId, message);
                  messages = messages.filter(
                    (candidate) =>
                      candidate.messageId !== binding.optimisticLocalId ||
                      !isOptimisticMessage(candidate),
                  );
                } else {
                  messages = reconcileOptimistic(messages, message);
                }
                const reconciledOwnedOptimistic =
                  ownedOptimistic !== undefined &&
                  !messages.some(
                    (candidate) => candidate.messageId === owner?.localId,
                  );
                if (owner && reconciledOwnedOptimistic) {
                  updateOptimisticOwnerTurnId(owner, message.messageId);
                }
              }
              const runtimeState =
                owner &&
                isTurnTimerFrame(message) &&
                turnTimerUserMessageId(message) !== owner.turnUserMessageId
                  ? {
                      status: prev.status,
                      error: prev.error,
                      turnActive: prev.turnActive,
                    }
                  : deriveStatus(prev, message);
              const { status, error, turnActive } = runtimeState;
              const turnGroups = computeIncrementalTurnGroups(
                chatId,
                messages,
                cacheFor(chatId),
                turnActive,
              );
              if (
                owner &&
                arrivalSeq > owner.baselineSeq &&
                advancesTurnLifecycle &&
                (isTerminalTurnTimerFrame(message) ||
                  (message.role === 'assistant' && message.status === 'failed'))
              ) {
                removeOptimisticOwner(chatId);
              }
              const nextRoute: ChatRoute = {
                scope: event.scope,
                workspaceLocalId: event.workspaceLocalId,
                worktreeLocalId: event.worktreeLocalId,
              };
              const route =
                prev.route &&
                prev.route.scope === nextRoute.scope &&
                prev.route.workspaceLocalId === nextRoute.workspaceLocalId &&
                prev.route.worktreeLocalId === nextRoute.worktreeLocalId
                  ? prev.route
                  : nextRoute;
              const thread: ChatThreadState = {
                ...prev,
                chatId,
                messages,
                turnGroups,
                status,
                error,
                turnActive,
                lastEventAt: message.updatedAtMs ?? message.createdAtMs,
                route,
              };
              return { threads: { ...state.threads, [chatId]: thread } };
            },
            [event.chatId],
          );
          if (
            event.message.status !== 'streaming' ||
            isAuthoritativeTurnLifecycleFrame(event.message)
          )
            scheduleSemanticCheck(event.chatId);
        },

        addOptimisticUserMessage(chatId, args): void {
          set(
            (state) => {
              const prev = state.threads[chatId] ?? emptyThread(chatId);
              const optimistic = makeOptimisticUserMessage({ chatId, ...args });
              const raised: Pick<
                ChatThreadState,
                'status' | 'error' | 'turnActive'
              > = { status: 'streaming', error: null, turnActive: true };
              const lateEchoCandidates = withoutConsumedEchoes(
                chatId,
                prev.messages,
              );
              if (hasAuthoritativeMatch(lateEchoCandidates, optimistic)) {
                const authoritativeEcho = lateEchoCandidates.find((message) =>
                  hasAuthoritativeMatch([message], optimistic),
                );
                putOptimisticOwner(chatId, {
                  localId: optimistic.messageId,
                  turnUserMessageId:
                    authoritativeEcho?.messageId ?? optimistic.messageId,
                  baselineSeq: authoritativeSeq,
                  baseline: {
                    status: prev.status,
                    error: prev.error,
                    turnActive: prev.turnActive,
                  },
                });
                return {
                  threads: {
                    ...state.threads,
                    [chatId]: { ...prev, ...raised },
                  },
                };
              }
              putOptimisticOwner(chatId, {
                localId: optimistic.messageId,
                turnUserMessageId: optimistic.messageId,
                baselineSeq: authoritativeSeq,
                baseline: {
                  status: prev.status,
                  error: prev.error,
                  turnActive: prev.turnActive,
                },
              });
              const messages = upsertMessage(prev.messages, optimistic);
              const turnGroups = computeIncrementalTurnGroups(
                chatId,
                messages,
                cacheFor(chatId),
                raised.turnActive,
              );
              return {
                threads: {
                  ...state.threads,
                  [chatId]: { ...prev, messages, turnGroups, ...raised },
                },
              };
            },
            [chatId],
          );
        },

        bindOptimisticSend(chatId, args): void {
          const optimisticLocalId = normalizeOptimisticLocalId(
            args.optimisticLocalId,
          );
          putOptimisticBinding(chatId, {
            optimisticLocalId,
            userMessageId: args.userMessageId,
          });
          set((state) => state, [chatId]);
        },

        rollbackOptimisticSend(chatId, args): void {
          const optimisticLocalId = normalizeOptimisticLocalId(args.localId);
          const binding = optimisticSendBindings.get(chatId);
          if (binding?.optimisticLocalId === optimisticLocalId) {
            removeOptimisticBinding(chatId);
          }
          set(
            (state) => {
              const prev = state.threads[chatId];
              if (!prev) {
                return state;
              }
              const owner = optimisticRaiseOwners.get(chatId);
              if (owner?.localId !== optimisticLocalId) {
                return state;
              }
              const ownedOptimistic = prev.messages.find(
                (message) =>
                  message.messageId === optimisticLocalId &&
                  isOptimisticMessage(message),
              );
              if (!ownedOptimistic) {
                return state;
              }

              removeOptimisticOwner(chatId);
              const messages = prev.messages.filter(
                (message) => message.messageId !== optimisticLocalId,
              );
              const turnGroups = computeIncrementalTurnGroups(
                chatId,
                messages,
                cacheFor(chatId),
                owner.baseline.turnActive,
              );
              return {
                threads: {
                  ...state.threads,
                  [chatId]: {
                    ...prev,
                    messages,
                    turnGroups,
                    ...owner.baseline,
                  },
                },
              };
            },
            [chatId],
          );
        },

        adoptThread(sourceChatId, targetChatId): void {
          if (sourceChatId === targetChatId) {
            return;
          }
          const hadPendingPersist = persistTimers.has(sourceChatId);
          cancelPersist(sourceChatId);
          caches.delete(sourceChatId);
          removeResidencyCandidate(sourceChatId);
          const sourceHandles = interestHandlesByChatId.get(sourceChatId);
          if (sourceHandles?.size) {
            const targetHandles =
              interestHandlesByChatId.get(targetChatId) ??
              new Set<ThreadHandle>();
            for (const handle of Array.from(sourceHandles)) {
              handle.chatId = targetChatId;
              targetHandles.add(handle);
            }
            interestHandlesByChatId.set(targetChatId, targetHandles);
            interestHandlesByChatId.delete(sourceChatId);
          }
          if (isRetained(targetChatId)) removeResidencyCandidate(targetChatId);
          else addReleasedMru(targetChatId);
          const carriedBinding = optimisticSendBindings.get(sourceChatId);
          if (carriedBinding) {
            removeOptimisticBinding(sourceChatId);
            putOptimisticBinding(targetChatId, carriedBinding);
          }
          const carriedSends = earlierSends.get(sourceChatId);
          if (carriedSends) {
            earlierSends.delete(sourceChatId);
            earlierSends.set(
              targetChatId,
              new Map([
                ...(earlierSends.get(targetChatId) ?? []),
                ...carriedSends,
              ]),
            );
          }
          const carriedConsumed = consumedBindingEchoes.get(sourceChatId);
          if (carriedConsumed?.length) {
            consumedBindingEchoes.delete(sourceChatId);
            const existing = consumedBindingEchoes.get(targetChatId) ?? [];
            consumedBindingEchoes.set(
              targetChatId,
              pruneConsumedEchoes([...existing, ...carriedConsumed]),
            );
          }
          set(
            (state) => {
              const source = state.threads[sourceChatId];
              if (!source) {
                return state;
              }
              const target =
                state.threads[targetChatId] ?? emptyThread(targetChatId);
              const sourceMessages = source.messages.map((message) =>
                message.chatId === targetChatId
                  ? message
                  : { ...message, chatId: targetChatId },
              );
              const binding = optimisticSendBindings.get(targetChatId);
              const boundEcho = binding
                ? target.messages.find(
                    (message) =>
                      !isOptimisticMessage(message) &&
                      message.role === 'user' &&
                      message.messageId === binding.userMessageId,
                  )
                : undefined;
              const targetConsumed = consumedEchoIdsFor(targetChatId);
              let messages = sourceMessages;
              for (const message of target.messages) {
                const optimistic =
                  message === boundEcho && binding
                    ? sourceMessages.find(
                        (row) => row.messageId === binding.optimisticLocalId,
                      )
                    : undefined;
                messages = upsertMessage(
                  messages,
                  optimistic
                    ? retainMessageMetadata(message, optimistic)
                    : message,
                );
                if (
                  !isOptimisticMessage(message) &&
                  message !== boundEcho &&
                  !targetConsumed?.has(message.messageId)
                ) {
                  messages = reconcileOptimistic(messages, message);
                }
              }
              messages = orderMessages(messages);

              if (binding && boundEcho) {
                removeOptimisticBinding(targetChatId);
                rememberConsumedEcho(targetChatId, boundEcho);
                messages = messages.filter(
                  (message) =>
                    message.messageId !== binding.optimisticLocalId ||
                    !isOptimisticMessage(message),
                );
              }

              const owner = optimisticRaiseOwners.get(sourceChatId);
              if (owner) {
                const ownedOptimistic = sourceMessages.find(
                  (message) =>
                    message.messageId === owner.localId &&
                    isOptimisticMessage(message),
                );
                const authoritativeEcho =
                  (binding?.optimisticLocalId === owner.localId
                    ? boundEcho
                    : undefined) ??
                  (ownedOptimistic
                    ? target.messages.find(
                        (message) =>
                          message !== boundEcho &&
                          !targetConsumed?.has(message.messageId) &&
                          hasAuthoritativeMatch([message], ownedOptimistic),
                      )
                    : undefined);
                if (authoritativeEcho) {
                  updateOptimisticOwnerTurnId(
                    owner,
                    authoritativeEcho.messageId,
                  );
                } else if (
                  owner.turnUserMessageId.startsWith(OPTIMISTIC_ID_PREFIX)
                ) {
                  const streamingTimers = target.messages
                    .filter(
                      (message) =>
                        message.status === 'streaming' &&
                        turnTimerUserMessageId(message) !== undefined,
                    )
                    .sort((a, b) => messageRevision(a) - messageRevision(b));
                  const streamingTimer =
                    streamingTimers[streamingTimers.length - 1];
                  const timerUserMessageId = streamingTimer
                    ? turnTimerUserMessageId(streamingTimer)
                    : undefined;
                  if (timerUserMessageId) {
                    updateOptimisticOwnerTurnId(owner, timerUserMessageId);
                  }
                }
                removeOptimisticOwner(sourceChatId);
                const ownedTurnEnded = target.messages.some(
                  (message) =>
                    (isTerminalTurnTimerFrame(message) &&
                      turnTimerUserMessageId(message) ===
                        owner.turnUserMessageId) ||
                    (message.role === 'assistant' &&
                      message.status === 'failed'),
                );
                if (!ownedTurnEnded) {
                  putOptimisticOwner(targetChatId, owner);
                }
              }

              let runtimeState: Pick<
                ChatThreadState,
                'status' | 'error' | 'turnActive'
              > = {
                status: source.status,
                error: source.error,
                turnActive: source.turnActive,
              };
              for (const message of target.messages
                .slice()
                .sort((a, b) => messageRevision(a) - messageRevision(b))) {
                if (
                  owner &&
                  isTurnTimerFrame(message) &&
                  turnTimerUserMessageId(message) !== owner.turnUserMessageId
                ) {
                  continue;
                }
                runtimeState = deriveStatus(
                  { ...source, ...runtimeState },
                  message,
                );
              }

              const targetCache = cacheFor(targetChatId);
              targetCache.chatId = '';
              targetCache.completedGroups = new Map();
              const turnGroups = computeIncrementalTurnGroups(
                targetChatId,
                messages,
                targetCache,
                runtimeState.turnActive,
              );
              const thread: ChatThreadState = {
                ...target,
                chatId: targetChatId,
                messages,
                turnGroups,
                ...runtimeState,
                queuedMessages: target.queuedMessages,
                waitingDelegationIds: target.waitingDelegationIds,
                inputDelivery: target.inputDelivery,
                steeringCapabilities: target.steeringCapabilities,
                lastEventAt:
                  target.lastEventAt === undefined
                    ? source.lastEventAt
                    : source.lastEventAt === undefined
                      ? target.lastEventAt
                      : Math.max(target.lastEventAt, source.lastEventAt),
                planMode: source.planMode,
                proposalMode: source.proposalMode,
                thinkingLevel: source.thinkingLevel,
                pendingPlanExit: source.pendingPlanExit,
                route: target.route ?? source.route,
              };
              const threads = { ...state.threads, [targetChatId]: thread };
              delete threads[sourceChatId];
              const seededSettingsChatIds = {
                ...(state.seededSettingsChatIds ?? {}),
              };
              if (seededSettingsChatIds[sourceChatId]) {
                seededSettingsChatIds[targetChatId] = true;
              }
              delete seededSettingsChatIds[sourceChatId];
              const settingsPersistFailedChatIds = {
                ...(state.settingsPersistFailedChatIds ?? {}),
              };
              if (settingsPersistFailedChatIds[sourceChatId]) {
                settingsPersistFailedChatIds[targetChatId] = true;
              }
              delete settingsPersistFailedChatIds[sourceChatId];
              return {
                threads,
                seededSettingsChatIds,
                settingsPersistFailedChatIds,
              };
            },
            [sourceChatId, targetChatId],
          );
          if (hadPendingPersist) schedulePersist(targetChatId);
        },

        seedTabSettings(chatId, settings, options): void {
          if (
            options?.ifAbsent === true &&
            holder.store?.getState().seededSettingsChatIds?.[chatId]
          ) {
            return;
          }
          set((state) => ({
            seededSettingsChatIds: {
              ...(state.seededSettingsChatIds ?? {}),
              [chatId]: true,
            },
          }));
          patchThread(chatId, {
            planMode: settings.planMode,
            proposalMode: settings.proposalMode,
            thinkingLevel: settings.thinkingLevel,
            ...(settings.pendingPlanExit !== undefined
              ? { pendingPlanExit: settings.pendingPlanExit }
              : {}),
          });
        },

        setPlanMode(chatId, planMode): void {
          patchThread(chatId, { planMode }, true);
          schedulePersist(chatId);
        },

        setProposalMode(chatId, proposalMode): void {
          patchThread(chatId, { proposalMode }, true);
          schedulePersist(chatId);
        },

        setThinkingLevel(chatId, thinkingLevel): void {
          patchThread(chatId, { thinkingLevel }, true);
          schedulePersist(chatId);
        },

        cycleThinkingLevel(chatId, providerType, supportedLevels): void {
          set(
            (state) => {
              const prev = state.threads[chatId] ?? emptyThread(chatId);
              const thinkingLevel = advanceThinkingLevel(
                prev.thinkingLevel,
                supportedLevels ?? providerFallbackThinkingLevels(providerType),
              );
              return {
                threads: {
                  ...state.threads,
                  [chatId]: { ...prev, thinkingLevel },
                },
                seededSettingsChatIds: {
                  ...(state.seededSettingsChatIds ?? {}),
                  [chatId]: true,
                },
              };
            },
            [chatId],
          );
          schedulePersist(chatId);
        },

        setPendingPlanExit(chatId, pendingPlanExit): void {
          patchThread(chatId, { pendingPlanExit }, true);
          schedulePersist(chatId);
        },

        flushPersist(chatId): void {
          cancelPersist(chatId);
          doPersist(chatId);
        },

        retryPersistSettings(chatId): void {
          cancelPersist(chatId);
          doPersist(chatId);
        },
      };
    },
  );
  holder.store = store;

  let unsubscribe: (() => void) | null = null;
  store[CLIENT_STORE_ACTIVATE] = (): void => {
    disposed = false;
    if (unsubscribe) return;
    unsubscribe = client.subscribe('chat.message', (event) => {
      store.getState().ingestMessageEvent(event);
    });
  };
  store[CLIENT_STORE_DISPOSE] = (): void => {
    disposed = true;
    storeLifetime += 1;
    unsubscribe?.();
    unsubscribe = null;
    persistTimers.forEach((timer) => clearTimeout(timer));
    persistTimers.clear();
    semanticTimers.forEach((timer) => clearTimeout(timer));
    semanticTimers.clear();
    repairedSemanticSignatures.clear();
    lastAuthoritativeArrivalAt.clear();
    optimisticRaiseOwners.clear();
    optimisticSendBindings.clear();
    earlierSends.clear();
    consumedBindingEchoes.clear();
    transcriptOwners.clear();
    heldEchoes.clear();
    caches.clear();
    for (const handles of Array.from(interestHandlesByChatId.values())) {
      for (const handle of Array.from(handles)) handle.live = false;
    }
    interestHandlesByChatId.clear();
    releasedMru.length = 0;
    releasedMruIds.clear();
    partialResidents.clear();
    protectedResidents.clear();
    inFlightPersistCounts.clear();
    persistEpochs.clear();
    persistAttempts.clear();
    externallyReferencedMessageIds.clear();
  };

  return store;
}

const chatStoreKey = Symbol('chat-store');

export function useChatStoreApi(): ClientStore<ChatStoreState> {
  return useCanopyClientStore<ChatStoreState>(chatStoreKey, createChatStore);
}

export function useChatStore<TSelected>(
  selector: (state: ChatStoreState) => TSelected,
): TSelected {
  return useChatStoreApi()(selector);
}

export const ChatThreadVisibleContext = createContext(true);

export function useRetainChatThread(chatId: string | null | undefined): void {
  const store = useChatStoreApi();
  const visible = useContext(ChatThreadVisibleContext);
  useEffect(() => {
    if (!visible || chatId === null || chatId === undefined) return;
    return store.getState().retainThread(chatId);
  }, [chatId, store, visible]);
}

export function useRetainChatThreads(
  chatIds: readonly string[],
  enabled = true,
): void {
  const store = useChatStoreApi();
  const visible = useContext(ChatThreadVisibleContext);
  const chatIdsKey =
    enabled && visible
      ? Array.from(new Set(chatIds)).sort().join('\u0000')
      : '';
  const heldRef = useRef(new Map<string, () => void>());
  useEffect(() => {
    const held = heldRef.current;
    const next = new Set(chatIdsKey === '' ? [] : chatIdsKey.split('\u0000'));
    for (const chatId of Array.from(next)) {
      if (!held.has(chatId))
        held.set(chatId, store.getState().retainThread(chatId));
    }
    for (const [chatId, release] of Array.from(held)) {
      if (next.has(chatId)) continue;
      held.delete(chatId);
      release();
    }
  }, [chatIdsKey, store]);
  useEffect(() => {
    const held = heldRef.current;
    return (): void => {
      for (const release of Array.from(held.values())) release();
      held.clear();
    };
  }, [store]);
}
