import type {
  ConversationV2State,
  DeliveryOutboxEntry,
} from '../session-v2/types';
import {
  disconnectsFromWindow,
  mergeSnapshotHistory,
} from '../session-v2/reducer';
import {
  parseConversationChangedEvent,
  parseConversationSnapshot,
} from '@/lib/cloud/conversation-v2-wire';

export const CLOUD_CONVERSATION_V2_DATABASE_NAME =
  'canopy-cloud-conversation-v2';
const DATABASE_VERSION = 3;
const RECORDS_STORE = 'conversationRecords';
const REVOCATIONS_STORE = 'accountRevocations';
const ACCOUNT_REVOCATION_STATE_STORE = 'accountRevocationState';
const BY_ACCOUNT = 'byAccount';
const BY_ACCOUNT_GENERATION = 'byAccountGeneration';
const DATABASE_OPEN_TIMEOUT_MS = 2000;
const RETRY_BACKOFF_BASE_MS = 250;
const RETRY_BACKOFF_MAX_MS = 8_000;

export interface ConversationV2CacheRecord {
  readonly accountKey: string;
  readonly authGeneration: string;
  readonly chatId: string;
  readonly state: ConversationV2State;
  readonly retiredDeliveryIds?: readonly string[];
  readonly draftText: string;
  readonly bindingEpoch?: string;
  readonly bindingParentEpoch?: string | null;
  readonly draftUpdatedAtMs?: number;
  readonly outboxUpdatedAtMs?: number;
  readonly deliveryUpdatedAtMs?: Readonly<Record<string, number>>;
  readonly outboxOrderUpdatedAtMs?: number;
  // Advances only when the canonical projection or its cursors change, so a
  // draft-only or outbox-only write cannot outrank a fresher projection.
  readonly projectionUpdatedAtMs?: number;
  readonly updatedAtMs: number;
}

export const CONVERSATION_V2_PERSISTENCE_REVOKED = Symbol(
  'conversation-v2-persistence-revoked',
);

export class ConversationV2GenerationRevokedError extends Error {
  constructor() {
    super('Conversation account generation is revoked');
    this.name = 'ConversationV2GenerationRevokedError';
  }
}

export type ConversationV2PersistenceResult =
  | ConversationV2CacheRecord
  | null
  | typeof CONVERSATION_V2_PERSISTENCE_REVOKED;

export interface ConversationV2Persistence {
  get(
    accountKey: string,
    authGeneration: string,
    chatId: string,
  ): Promise<ConversationV2PersistenceResult>;
  put(
    record: ConversationV2CacheRecord,
  ): Promise<ConversationV2PersistenceResult>;
  activateAccountGeneration(
    accountKey: string,
    authGeneration: string,
  ): Promise<void>;
  revokeAccount(accountKey: string, authGeneration: string): Promise<void>;
  /** Whether this page can't cache the chat until a reload (CAN-6871). */
  uncached(accountKey: string, authGeneration: string): boolean;
  close(): void;
}

export interface ConversationV2PersistenceOptions {
  readonly indexedDB?: IDBFactory;
  readonly databaseName?: string;
}

interface RevocationRecord {
  readonly accountKey: string;
  readonly authGeneration: string;
}

interface AccountRevocationState {
  readonly accountKey: string;
  readonly activeAuthGeneration: string | null;
}

function memoryKey(
  accountKey: string,
  authGeneration: string,
  chatId: string,
): string {
  return JSON.stringify([accountKey, authGeneration, chatId]);
}

function generationKey(accountKey: string, authGeneration: string): string {
  return JSON.stringify([accountKey, authGeneration]);
}

function recordKey(
  accountKey: string,
  authGeneration: string,
  chatId: string,
): [string, string, string] {
  return [accountKey, authGeneration, chatId];
}

function revocationKey(
  accountKey: string,
  authGeneration: string,
): [string, string] {
  return [accountKey, authGeneration];
}

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = (): void => resolve(request.result);
    request.onerror = (): void =>
      reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = (): void => resolve();
    transaction.onerror = (): void =>
      reject(transaction.error ?? new Error('IndexedDB transaction failed'));
    transaction.onabort = (): void =>
      reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function upgradeDatabase(request: IDBOpenDBRequest): void {
  const database = request.result;
  const records = database.objectStoreNames.contains(RECORDS_STORE)
    ? request.transaction?.objectStore(RECORDS_STORE)
    : database.createObjectStore(RECORDS_STORE, {
        keyPath: ['accountKey', 'authGeneration', 'chatId'],
      });
  if (records !== undefined) {
    if (!records.indexNames.contains(BY_ACCOUNT)) {
      records.createIndex(BY_ACCOUNT, 'accountKey', { unique: false });
    }
    if (!records.indexNames.contains(BY_ACCOUNT_GENERATION)) {
      records.createIndex(
        BY_ACCOUNT_GENERATION,
        ['accountKey', 'authGeneration'],
        { unique: false },
      );
    }
  }
  if (!database.objectStoreNames.contains(REVOCATIONS_STORE)) {
    database.createObjectStore(REVOCATIONS_STORE, {
      keyPath: ['accountKey', 'authGeneration'],
    });
  }
  if (!database.objectStoreNames.contains(ACCOUNT_REVOCATION_STATE_STORE)) {
    database.createObjectStore(ACCOUNT_REVOCATION_STATE_STORE, {
      keyPath: 'accountKey',
    });
  }
}

function openDatabase(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (database: IDBDatabase | null, error?: Error): void => {
      if (settled) {
        database?.close();
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (database === null) {
        reject(error ?? new Error('Unable to open conversation cache'));
        return;
      }
      database.onversionchange = (): void => database.close();
      resolve(database);
    };
    const request = factory.open(name, DATABASE_VERSION);
    const timer = setTimeout(
      () => finish(null, new Error('Opening conversation cache timed out')),
      DATABASE_OPEN_TIMEOUT_MS,
    );
    request.onupgradeneeded = (): void => upgradeDatabase(request);
    request.onsuccess = (): void => finish(request.result);
    request.onerror = (): void =>
      finish(
        null,
        request.error ?? new Error('Unable to open conversation cache'),
      );
    request.onblocked = (): void =>
      finish(null, new Error('Opening conversation cache was blocked'));
  });
}

function openRevocationDatabase(
  factory: IDBFactory,
  name: string,
): Promise<IDBDatabase | null> {
  return new Promise<IDBDatabase | null>((resolve) => {
    let settled = false;
    const finish = (database: IDBDatabase | null): void => {
      if (settled) {
        database?.close();
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(database);
    };
    const timer = setTimeout(() => finish(null), DATABASE_OPEN_TIMEOUT_MS);
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(name, DATABASE_VERSION);
    } catch {
      finish(null);
      return;
    }
    request.onupgradeneeded = (): void => upgradeDatabase(request);
    request.onsuccess = (): void => finish(request.result);
    request.onerror = (): void => finish(null);
    request.onblocked = (): void => finish(null);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isDecimalString(value: unknown): value is string {
  return typeof value === 'string' && /^\d+$/.test(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function accountStateAllowsGeneration(
  value: unknown,
  accountKey: string,
  authGeneration: string,
): boolean {
  if (value === undefined) return true;
  return (
    isRecord(value) &&
    value.accountKey === accountKey &&
    value.activeAuthGeneration === authGeneration
  );
}

function isDeliveryOutboxEntry(value: unknown): value is DeliveryOutboxEntry {
  if (!isRecord(value) || !isRecord(value.input)) return false;
  return (
    typeof value.clientRequestId === 'string' &&
    value.clientRequestId.length > 0 &&
    value.input.clientRequestId === value.clientRequestId &&
    Object.hasOwn(value.input, 'content') &&
    (value.input.requestId === undefined ||
      typeof value.input.requestId === 'string') &&
    (value.input.retryUncertain === undefined ||
      typeof value.input.retryUncertain === 'boolean') &&
    (value.input.deliveryRetry === undefined ||
      typeof value.input.deliveryRetry === 'boolean') &&
    (value.input.modelDefinitionId === undefined ||
      typeof value.input.modelDefinitionId === 'string') &&
    (value.input.fastMode === undefined ||
      typeof value.input.fastMode === 'boolean') &&
    (value.input.cloudAttachments === undefined ||
      Array.isArray(value.input.cloudAttachments)) &&
    (value.input.fileReferences === undefined ||
      Array.isArray(value.input.fileReferences)) &&
    ['queued', 'posting', 'accepted', 'uncertain', 'failed'].includes(
      String(value.status),
    ) &&
    typeof value.enqueuedAtMs === 'number' &&
    Number.isFinite(value.enqueuedAtMs) &&
    isNonNegativeInteger(value.attempts) &&
    (value.status === 'accepted'
      ? isDecimalString(value.acceptedStateVersion) &&
        (value.acceptedTurnId === undefined ||
          (typeof value.acceptedTurnId === 'string' &&
            value.acceptedTurnId.length > 0)) &&
        (value.acceptedMessageId === undefined ||
          (typeof value.acceptedMessageId === 'string' &&
            value.acceptedMessageId.length > 0))
      : value.acceptedStateVersion === undefined &&
        value.acceptedTurnId === undefined &&
        value.acceptedMessageId === undefined) &&
    (value.nextAttemptAtMs === undefined ||
      (isFiniteNumber(value.nextAttemptAtMs) && value.nextAttemptAtMs >= 0)) &&
    (value.lastError === undefined || typeof value.lastError === 'string') &&
    (value.lastErrorCode === undefined ||
      typeof value.lastErrorCode === 'string') &&
    (value.lastErrorStatus === undefined ||
      (typeof value.lastErrorStatus === 'number' &&
        Number.isSafeInteger(value.lastErrorStatus)))
  );
}

function hasValidRecovery(value: unknown): boolean {
  if (value === null) return true;
  if (
    !isRecord(value) ||
    !isNonNegativeInteger(value.generation) ||
    !['version-gap', 'server-required', 'buffer-overflow'].includes(
      String(value.reason),
    ) ||
    !Array.isArray(value.buffered)
  ) {
    return false;
  }
  try {
    for (const event of value.buffered) parseConversationChangedEvent(event);
    return true;
  } catch {
    return false;
  }
}

function hasValidCacheStateFields(state: Record<string, unknown>): boolean {
  const provisional = state.provisional;
  const validProvisional =
    provisional === null ||
    (isRecord(provisional) &&
      typeof provisional.sourceKey === 'string' &&
      typeof provisional.turnId === 'string' &&
      typeof provisional.userMessageId === 'string' &&
      typeof provisional.inferenceRunId === 'string' &&
      isNonNegativeInteger(provisional.executionGeneration) &&
      isNonNegativeInteger(provisional.nextStreamIndex) &&
      typeof provisional.text === 'string' &&
      typeof provisional.reasoning === 'string');
  const snapshotError = state.snapshotError;
  const validSnapshotError =
    snapshotError === null ||
    (isRecord(snapshotError) &&
      typeof snapshotError.message === 'string' &&
      typeof snapshotError.retryable === 'boolean');
  return (
    ['empty', 'cached', 'ready', 'recovering', 'revoked'].includes(
      String(state.status),
    ) &&
    (state.historySnapshotStateVersion === null ||
      isDecimalString(state.historySnapshotStateVersion)) &&
    isNullableString(state.eventAfter) &&
    isNullableString(state.streamResume) &&
    isNullableString(state.lastStreamToken) &&
    ['detached', 'attaching', 'attached'].includes(String(state.attachment)) &&
    validProvisional &&
    Array.isArray(state.outbox) &&
    state.outbox.every(isDeliveryOutboxEntry) &&
    Array.isArray(state.quarantinedLegacyDeliveries) &&
    state.quarantinedLegacyDeliveries.every(
      (delivery) =>
        isRecord(delivery) &&
        typeof delivery.clientRequestId === 'string' &&
        delivery.reason === 'uncertain',
    ) &&
    hasValidRecovery(state.recovery) &&
    isNonNegativeInteger(state.recoveryBufferLimit) &&
    validSnapshotError &&
    isNullableString(state.persistenceError)
  );
}

function hasValidCachedProjection(
  state: Record<string, unknown>,
  binding: unknown,
): boolean {
  if (!isRecord(binding) || typeof binding.sessionId !== 'string') return false;
  try {
    parseConversationSnapshot({
      protocolVersion: 2,
      sessionId: binding.sessionId,
      stateVersion: state.stateVersion ?? '0',
      sessionStatus:
        state.sessionStatus === 'UNKNOWN' ? 'OPEN' : state.sessionStatus,
      messages: state.messages,
      turns: state.turns,
      pendingTurnCount: state.pendingTurnCount,
      hasMoreHistory: state.hasMoreHistory,
      historyCursor: state.historyCursor,
      eventAfter: state.eventAfter ?? 'cache-empty',
      streamResume: state.streamResume ?? 'cache-empty',
    });
    return true;
  } catch {
    return false;
  }
}

function isCacheRecord(value: unknown): value is ConversationV2CacheRecord {
  if (!isRecord(value) || !isRecord(value.state)) return false;
  const binding = value.state.binding;
  return (
    typeof value.accountKey === 'string' &&
    typeof value.authGeneration === 'string' &&
    typeof value.chatId === 'string' &&
    typeof value.draftText === 'string' &&
    (value.bindingEpoch === undefined ||
      typeof value.bindingEpoch === 'string') &&
    (value.bindingParentEpoch === undefined ||
      value.bindingParentEpoch === null ||
      typeof value.bindingParentEpoch === 'string') &&
    (value.draftUpdatedAtMs === undefined ||
      isFiniteNumber(value.draftUpdatedAtMs)) &&
    (value.outboxUpdatedAtMs === undefined ||
      isFiniteNumber(value.outboxUpdatedAtMs)) &&
    (value.deliveryUpdatedAtMs === undefined ||
      (isRecord(value.deliveryUpdatedAtMs) &&
        !Array.isArray(value.deliveryUpdatedAtMs) &&
        Object.values(value.deliveryUpdatedAtMs).every(isFiniteNumber))) &&
    (value.outboxOrderUpdatedAtMs === undefined ||
      isFiniteNumber(value.outboxOrderUpdatedAtMs)) &&
    (value.projectionUpdatedAtMs === undefined ||
      isFiniteNumber(value.projectionUpdatedAtMs)) &&
    isFiniteNumber(value.updatedAtMs) &&
    (value.retiredDeliveryIds === undefined ||
      (Array.isArray(value.retiredDeliveryIds) &&
        value.retiredDeliveryIds.every((id) => typeof id === 'string'))) &&
    isRecord(binding) &&
    binding.protocolVersion === 2 &&
    binding.adapter === 'conversation-v2' &&
    binding.chatId === value.chatId &&
    typeof binding.sessionId === 'string' &&
    binding.sessionId.length > 0 &&
    isNonNegativeInteger(binding.bindingGeneration) &&
    (value.state.stateVersion === null ||
      isDecimalString(value.state.stateVersion)) &&
    hasValidCachedProjection(value.state, binding) &&
    hasValidCacheStateFields(value.state)
  );
}

function restoreAfterReload(
  record: ConversationV2CacheRecord,
): ConversationV2CacheRecord {
  return {
    ...record,
    state: {
      ...record.state,
      attachment: 'detached',
      provisional: null,
      outbox: record.state.outbox.map((entry) =>
        entry.status === 'posting'
          ? {
              ...entry,
              status: 'uncertain',
              lastError: 'Delivery outcome is uncertain after reload',
            }
          : entry,
      ),
    },
  };
}

function projectionUpdatedAtMs(record: ConversationV2CacheRecord): number {
  return record.projectionUpdatedAtMs ?? record.updatedAtMs;
}

function compareStateVersions(
  left: string | null,
  right: string | null,
): number {
  if (left === right) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  const leftValue = BigInt(left);
  const rightValue = BigInt(right);
  if (leftValue === rightValue) return 0;
  return leftValue < rightValue ? -1 : 1;
}

function acceptedRequestIds(state: ConversationV2State): Set<string> {
  return new Set([
    ...state.messages.flatMap((message) =>
      message.clientRequestId ? [message.clientRequestId] : [],
    ),
    ...state.turns.map((turn) => turn.clientRequestId),
  ]);
}

// Delivery-safety policy for sibling records. Uncertainty wins unless the user
// explicitly retries it; otherwise, a later attempt wins before status rank.
// Equal-attempt ranks retain the most informative state:
//   8 queued retry of an uncertain entry (retryUncertain)
//   7 uncertain
//   6 queued retry of a failed entry
//   5 failed
//   4 posting
//   1 fresh queued
// Ranking uncertain above a plain retry is deliberate: a sibling that saw a
// definite failure must not replay a request whose first outcome is unknown.
function deliveryRank(entry: DeliveryOutboxEntry): number {
  if (entry.status === 'queued' && entry.input.retryUncertain === true) {
    return 8;
  }
  if (entry.status === 'uncertain') return 7;
  if (entry.status === 'queued' && entry.attempts > 0) return 6;
  if (entry.status === 'failed') return 5;
  if (entry.status === 'posting') return 4;
  return 1;
}

function preferredDelivery(
  current: DeliveryOutboxEntry,
  incoming: DeliveryOutboxEntry,
  currentUpdatedAtMs: number,
  incomingUpdatedAtMs: number,
): DeliveryOutboxEntry {
  if (current.status === 'accepted' || incoming.status === 'accepted') {
    if (current.status !== 'accepted') return incoming;
    if (incoming.status !== 'accepted') return current;
    const currentVersion = BigInt(current.acceptedStateVersion ?? '0');
    const incomingVersion = BigInt(incoming.acceptedStateVersion ?? '0');
    if (currentVersion !== incomingVersion) {
      return currentVersion > incomingVersion ? current : incoming;
    }
    if (
      (current.acceptedTurnId === undefined) !==
      (incoming.acceptedTurnId === undefined)
    ) {
      return current.acceptedTurnId === undefined ? incoming : current;
    }
    return incomingUpdatedAtMs >= currentUpdatedAtMs ? incoming : current;
  }
  const currentExplicitRetry = current.input.retryUncertain === true;
  const incomingExplicitRetry = incoming.input.retryUncertain === true;
  if (current.status === 'uncertain' && !incomingExplicitRetry) return current;
  if (incoming.status === 'uncertain' && !currentExplicitRetry) return incoming;
  if (currentExplicitRetry !== incomingExplicitRetry) {
    return currentExplicitRetry ? current : incoming;
  }
  const currentRetriesContinuation =
    current.status === 'queued' &&
    incoming.status === 'failed' &&
    incoming.lastErrorCode === 'continuation_failed';
  const incomingRetriesContinuation =
    incoming.status === 'queued' &&
    current.status === 'failed' &&
    current.lastErrorCode === 'continuation_failed';
  // Credit-held tails have never posted, so attempts cannot distinguish an
  // explicit retry from their prior hold. Only a queued row retaining that
  // credit provenance can release it; a stale fresh enqueue cannot.
  const currentRetriesCreditHold =
    current.status === 'queued' &&
    current.attempts === 0 &&
    current.lastErrorCode === 'INSUFFICIENT_CREDITS' &&
    incoming.status === 'failed' &&
    incoming.attempts === 0 &&
    incoming.lastErrorCode === 'INSUFFICIENT_CREDITS';
  const incomingRetriesCreditHold =
    incoming.status === 'queued' &&
    incoming.attempts === 0 &&
    incoming.lastErrorCode === 'INSUFFICIENT_CREDITS' &&
    current.status === 'failed' &&
    current.attempts === 0 &&
    current.lastErrorCode === 'INSUFFICIENT_CREDITS';
  if (
    currentRetriesContinuation ||
    incomingRetriesContinuation ||
    currentRetriesCreditHold ||
    incomingRetriesCreditHold
  ) {
    return incomingUpdatedAtMs >= currentUpdatedAtMs ? incoming : current;
  }
  if (current.attempts !== incoming.attempts) {
    return current.attempts > incoming.attempts ? current : incoming;
  }
  const currentRank = deliveryRank(current);
  const incomingRank = deliveryRank(incoming);
  if (currentRank !== incomingRank) {
    return currentRank > incomingRank ? current : incoming;
  }
  return incomingUpdatedAtMs >= currentUpdatedAtMs ? incoming : current;
}

function deliveryUpdatedAtMs(
  record: ConversationV2CacheRecord,
  clientRequestId: string,
): number {
  const deliveryTimestamp =
    record.deliveryUpdatedAtMs !== undefined &&
    Object.hasOwn(record.deliveryUpdatedAtMs, clientRequestId)
      ? record.deliveryUpdatedAtMs[clientRequestId]
      : undefined;
  return deliveryTimestamp ?? record.outboxUpdatedAtMs ?? record.updatedAtMs;
}

function outboxOrderUpdatedAtMs(record: ConversationV2CacheRecord): number {
  return (
    record.outboxOrderUpdatedAtMs ??
    record.outboxUpdatedAtMs ??
    record.updatedAtMs
  );
}

interface MergedOutbox {
  readonly entries: DeliveryOutboxEntry[];
  readonly deliveryUpdatedAtMs: Readonly<Record<string, number>>;
}

function mergeEqualAuthorityOrder(
  current: readonly DeliveryOutboxEntry[],
  incoming: readonly DeliveryOutboxEntry[],
): readonly string[] {
  const entriesById = new Map<string, DeliveryOutboxEntry>();
  for (const entry of [...current, ...incoming]) {
    const existing = entriesById.get(entry.clientRequestId);
    if (existing === undefined || entry.enqueuedAtMs < existing.enqueuedAtMs) {
      entriesById.set(entry.clientRequestId, entry);
    }
  }

  const successors = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  for (const clientRequestId of entriesById.keys()) {
    successors.set(clientRequestId, new Set());
    inDegree.set(clientRequestId, 0);
  }
  for (const sequence of [current, incoming]) {
    let previousClientRequestId: string | null = null;
    for (const entry of sequence) {
      if (
        previousClientRequestId !== null &&
        previousClientRequestId !== entry.clientRequestId
      ) {
        const nextIds = successors.get(previousClientRequestId);
        if (nextIds !== undefined && !nextIds.has(entry.clientRequestId)) {
          nextIds.add(entry.clientRequestId);
          inDegree.set(
            entry.clientRequestId,
            (inDegree.get(entry.clientRequestId) ?? 0) + 1,
          );
        }
      }
      previousClientRequestId = entry.clientRequestId;
    }
  }

  const compare = (leftId: string, rightId: string): number => {
    const left = entriesById.get(leftId);
    const right = entriesById.get(rightId);
    const enqueueDifference =
      (left?.enqueuedAtMs ?? 0) - (right?.enqueuedAtMs ?? 0);
    if (enqueueDifference !== 0) return enqueueDifference;
    if (leftId < rightId) return -1;
    return leftId > rightId ? 1 : 0;
  };
  const ready = [...inDegree.entries()]
    .filter(([, degree]) => degree === 0)
    .map(([clientRequestId]) => clientRequestId);
  const ordered: string[] = [];
  while (ready.length > 0) {
    ready.sort(compare);
    const clientRequestId = ready.shift();
    if (clientRequestId === undefined) break;
    ordered.push(clientRequestId);
    for (const successor of successors.get(clientRequestId) ?? []) {
      const remaining = (inDegree.get(successor) ?? 0) - 1;
      inDegree.set(successor, remaining);
      if (remaining === 0) ready.push(successor);
    }
  }

  if (ordered.length === entriesById.size) return ordered;
  const emitted = new Set(ordered);
  const conflicting = [...entriesById.keys()]
    .filter((clientRequestId) => !emitted.has(clientRequestId))
    .sort(compare);
  return [...ordered, ...conflicting];
}

function mergeOutbox(
  current: ConversationV2CacheRecord | null,
  incoming: ConversationV2CacheRecord,
  canonicalState: ConversationV2State,
  retired: ReadonlySet<string>,
  incomingSupersedesCurrent: boolean,
): MergedOutbox {
  const accepted = acceptedRequestIds(canonicalState);
  const currentEntries = new Map(
    (current?.state.outbox ?? []).map((entry) => [
      entry.clientRequestId,
      entry,
    ]),
  );
  const incomingEntries = new Map(
    incoming.state.outbox.map((entry) => [entry.clientRequestId, entry]),
  );
  const currentOutbox = current?.state.outbox ?? [];
  const incomingOrderUpdatedAtMs = outboxOrderUpdatedAtMs(incoming);
  const currentOrderUpdatedAtMs =
    current === null ? null : outboxOrderUpdatedAtMs(current);
  // Binding authority is not queue-order authority: a newer explicit order
  // wins, while equal-authority siblings preserve both observed sequences.
  const orderedClientRequestIds =
    currentOrderUpdatedAtMs === null
      ? incoming.state.outbox.map((entry) => entry.clientRequestId)
      : incomingOrderUpdatedAtMs > currentOrderUpdatedAtMs
        ? [...incoming.state.outbox, ...currentOutbox].map(
            (entry) => entry.clientRequestId,
          )
        : incomingOrderUpdatedAtMs < currentOrderUpdatedAtMs
          ? [...currentOutbox, ...incoming.state.outbox].map(
              (entry) => entry.clientRequestId,
            )
          : mergeEqualAuthorityOrder(currentOutbox, incoming.state.outbox);
  const merged: DeliveryOutboxEntry[] = [];
  const mergedUpdatedAtMs = new Map<string, number>();
  const added = new Set<string>();
  for (const clientRequestId of orderedClientRequestIds) {
    if (
      added.has(clientRequestId) ||
      accepted.has(clientRequestId) ||
      retired.has(clientRequestId)
    ) {
      continue;
    }
    const currentEntry = currentEntries.get(clientRequestId);
    const incomingEntry = incomingEntries.get(clientRequestId);
    // Handover changes projection authority, not delivery safety: a matching
    // entry still merges by attempts and rank so a stale child cannot regress it.
    let selected: DeliveryOutboxEntry;
    let selectedUpdatedAtMs: number;
    if (currentEntry === undefined || current === null) {
      if (incomingEntry === undefined) continue;
      selected = incomingEntry;
      selectedUpdatedAtMs = deliveryUpdatedAtMs(
        incoming,
        selected.clientRequestId,
      );
    } else if (incomingEntry === undefined) {
      selected = currentEntry;
      selectedUpdatedAtMs = deliveryUpdatedAtMs(
        current,
        selected.clientRequestId,
      );
    } else {
      const currentEntryUpdatedAtMs = deliveryUpdatedAtMs(
        current,
        currentEntry.clientRequestId,
      );
      const incomingEntryUpdatedAtMs = deliveryUpdatedAtMs(
        incoming,
        incomingEntry.clientRequestId,
      );
      // A child binding quarantines a receipt that the parent can no longer
      // reconcile. Preserve that authority boundary instead of reviving the
      // parent's accepted metadata through the normal delivery-safety merge.
      selected =
        incomingSupersedesCurrent &&
        currentEntry.status === 'accepted' &&
        incomingEntry.status === 'uncertain' &&
        incomingEntry.acceptedStateVersion === undefined &&
        incomingEntry.acceptedTurnId === undefined
          ? incomingEntry
          : preferredDelivery(
              currentEntry,
              incomingEntry,
              currentEntryUpdatedAtMs,
              incomingEntryUpdatedAtMs,
            );
      selectedUpdatedAtMs =
        selected === incomingEntry
          ? incomingEntryUpdatedAtMs
          : currentEntryUpdatedAtMs;
      if (
        selected.input.deliveryRetry !== true &&
        (currentEntry.input.deliveryRetry === true ||
          incomingEntry.input.deliveryRetry === true)
      ) {
        selected = {
          ...selected,
          input: { ...selected.input, deliveryRetry: true },
        };
      }
    }
    merged.push(selected);
    mergedUpdatedAtMs.set(selected.clientRequestId, selectedUpdatedAtMs);
    added.add(clientRequestId);
  }
  return {
    entries: merged,
    deliveryUpdatedAtMs: Object.fromEntries(mergedUpdatedAtMs),
  };
}

function richerHistoryState(
  current: ConversationV2State,
  incoming: ConversationV2State,
  canonical: ConversationV2State,
): ConversationV2State {
  const nonCanonical = canonical === current ? incoming : current;
  // Rows that do not connect to a capped window go, with their cursor: the
  // window's own cursor pages them in again (CAN-6924).
  if (disconnectsFromWindow(nonCanonical, canonical)) return canonical;
  const { messages, turns } = mergeSnapshotHistory(
    nonCanonical,
    canonical.messages,
    canonical.turns,
  );
  // The peer's cursor only stays valid when its older history survived pruning
  // and it was paged against the same snapshot fence as the canonical record.
  const retainedOlderHistory =
    messages.length > canonical.messages.length ||
    turns.length > canonical.turns.length;
  const historySource =
    retainedOlderHistory &&
    compareStateVersions(
      nonCanonical.historySnapshotStateVersion,
      canonical.historySnapshotStateVersion,
    ) === 0
      ? nonCanonical
      : canonical;
  return {
    ...canonical,
    messages,
    turns,
    hasMoreHistory: historySource.hasMoreHistory,
    historyCursor: historySource.historyCursor,
    historySnapshotStateVersion: historySource.historySnapshotStateVersion,
  };
}

function mergeCacheRecords(
  current: ConversationV2CacheRecord | null,
  incoming: ConversationV2CacheRecord,
  materializeProjectionTimestamp = false,
): ConversationV2CacheRecord {
  const currentEpoch = current?.bindingEpoch;
  const incomingEpoch = incoming.bindingEpoch;
  let candidate = incoming;
  let incomingSupersedesCurrent = false;
  if (current !== null && currentEpoch !== undefined) {
    if (incomingEpoch === currentEpoch) {
      if (
        incoming.state.binding.sessionId !== current.state.binding.sessionId
      ) {
        return current;
      }
    } else if (
      incomingEpoch !== undefined &&
      incoming.bindingParentEpoch === currentEpoch
    ) {
      incomingSupersedesCurrent = true;
    } else if (
      incomingEpoch !== undefined &&
      incoming.state.binding.sessionId === current.state.binding.sessionId &&
      (incoming.bindingParentEpoch ?? null) ===
        (current.bindingParentEpoch ?? null)
    ) {
      candidate = {
        ...incoming,
        bindingEpoch: currentEpoch,
        bindingParentEpoch: current.bindingParentEpoch ?? null,
      };
    } else {
      return current;
    }
  } else if (current !== null && incomingEpoch !== undefined) {
    incomingSupersedesCurrent = true;
  }
  const versionComparison = compareStateVersions(
    candidate.state.stateVersion,
    current?.state.stateVersion ?? null,
  );
  const incomingIsCanonical =
    current === null ||
    incomingSupersedesCurrent ||
    versionComparison > 0 ||
    (versionComparison === 0 &&
      candidate.projectionUpdatedAtMs !== undefined &&
      (current.projectionUpdatedAtMs === undefined ||
        candidate.projectionUpdatedAtMs > current.projectionUpdatedAtMs));
  const canonical = incomingIsCanonical ? candidate : current;
  const canonicalState =
    current !== null &&
    !incomingSupersedesCurrent &&
    versionComparison === 0 &&
    current.state.binding.sessionId === candidate.state.binding.sessionId
      ? richerHistoryState(current.state, candidate.state, canonical.state)
      : canonical.state;
  const currentDraftUpdatedAtMs =
    current?.draftUpdatedAtMs ?? current?.updatedAtMs ?? 0;
  const incomingDraftUpdatedAtMs =
    candidate.draftUpdatedAtMs ?? candidate.updatedAtMs;
  // Drafts are selected by their own timestamp even across handover so a
  // stale child cannot overwrite text a sibling tab edited later.
  const latestDraft =
    current === null || incomingDraftUpdatedAtMs >= currentDraftUpdatedAtMs
      ? candidate
      : current;
  const currentOutbox = current?.state.outbox ?? [];
  const retired = new Set([
    ...(current?.retiredDeliveryIds ?? []),
    ...(candidate.retiredDeliveryIds ?? []),
  ]);
  const accepted = new Set([
    ...acceptedRequestIds(canonicalState),
    ...(current === null ? [] : acceptedRequestIds(current.state)),
    ...acceptedRequestIds(candidate.state),
  ]);
  for (const entry of [...currentOutbox, ...candidate.state.outbox]) {
    if (accepted.has(entry.clientRequestId)) retired.add(entry.clientRequestId);
  }
  // Never evict this fence: sibling records can outlive bounded history.
  const retiredDeliveryIds = [...retired];
  const retainedRetirements = new Set(retiredDeliveryIds);
  const mergedOutbox = mergeOutbox(
    current,
    candidate,
    canonicalState,
    retainedRetirements,
    incomingSupersedesCurrent,
  );
  return {
    ...canonical,
    projectionUpdatedAtMs: materializeProjectionTimestamp
      ? projectionUpdatedAtMs(canonical)
      : canonical.projectionUpdatedAtMs,
    draftText: latestDraft.draftText,
    draftUpdatedAtMs: Math.max(
      currentDraftUpdatedAtMs,
      incomingDraftUpdatedAtMs,
    ),
    outboxUpdatedAtMs: Math.max(
      current?.outboxUpdatedAtMs ?? current?.updatedAtMs ?? 0,
      candidate.outboxUpdatedAtMs ?? candidate.updatedAtMs,
    ),
    deliveryUpdatedAtMs: mergedOutbox.deliveryUpdatedAtMs,
    outboxOrderUpdatedAtMs: Math.max(
      current === null ? 0 : outboxOrderUpdatedAtMs(current),
      outboxOrderUpdatedAtMs(candidate),
    ),
    retiredDeliveryIds,
    state: {
      ...canonicalState,
      outbox: mergedOutbox.entries,
    },
    updatedAtMs: Math.max(
      current?.updatedAtMs ?? candidate.updatedAtMs,
      candidate.updatedAtMs,
    ),
  };
}

async function deleteAccountRecords(
  store: IDBObjectStore,
  revocations: IDBObjectStore,
  accountKey: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = store
      .index(BY_ACCOUNT)
      .openCursor(IDBKeyRange.only(accountKey));
    request.onerror = (): void =>
      reject(request.error ?? new Error('IndexedDB cursor failed'));
    request.onsuccess = (): void => {
      const cursor = request.result;
      if (cursor === null) {
        resolve();
        return;
      }
      const value = cursor.value;
      if (isRecord(value) && typeof value.authGeneration === 'string') {
        const revocation: RevocationRecord = {
          accountKey,
          authGeneration: value.authGeneration,
        };
        revocations.put(revocation);
      }
      cursor.delete();
      cursor.continue();
    };
  });
}

async function deleteAccountGenerationRecords(
  store: IDBObjectStore,
  accountKey: string,
  authGeneration: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = store
      .index(BY_ACCOUNT_GENERATION)
      .openCursor(IDBKeyRange.only([accountKey, authGeneration]));
    request.onerror = (): void =>
      reject(request.error ?? new Error('IndexedDB cursor failed'));
    request.onsuccess = (): void => {
      const cursor = request.result;
      if (cursor === null) {
        resolve();
        return;
      }
      cursor.delete();
      cursor.continue();
    };
  });
}

class BrowserConversationV2Persistence implements ConversationV2Persistence {
  private readonly memory = new Map<string, ConversationV2CacheRecord>();
  private readonly pending = new Map<string, number>();
  private readonly revoked = new Set<string>();
  /**
   * Generations activated while the cache was slow or failed to open
   * (CAN-6871): nothing is read from or written to the cache for them on
   * this page. The next load activates them normally.
   */
  private readonly unconfirmed = new Set<string>();
  private readonly activeMemoryGeneration = new Map<string, string | null>();
  private readonly activationSequence = new Map<string, number>();
  private databasePromise: Promise<IDBDatabase | null> | null = null;
  private handle: IDBDatabase | null = null;
  private retryAttempts = 0;
  private retryAfterMs = 0;
  private closed = false;

  constructor(
    private readonly factory: IDBFactory | undefined,
    private readonly databaseName: string,
  ) {}

  private database(): Promise<IDBDatabase | null> {
    if (
      this.closed ||
      this.factory === undefined ||
      Date.now() < this.retryAfterMs
    ) {
      return Promise.resolve(null);
    }
    this.databasePromise ??= openDatabase(this.factory, this.databaseName)
      .then((database) => {
        if (this.closed) {
          database.close();
          return null;
        }
        this.handle = database;
        return database;
      })
      .catch(() => {
        this.degrade();
        return null;
      });
    return this.databasePromise;
  }

  private degrade(database?: IDBDatabase): void {
    database?.close();
    this.handle = null;
    this.databasePromise = null;
    const delayMs = Math.min(
      RETRY_BACKOFF_BASE_MS * 2 ** Math.min(this.retryAttempts, 30),
      RETRY_BACKOFF_MAX_MS,
    );
    this.retryAttempts += 1;
    this.retryAfterMs = Date.now() + delayMs;
  }

  private recordSuccess(): void {
    this.retryAttempts = 0;
    this.retryAfterMs = 0;
  }

  private memoryResult(key: string): ConversationV2CacheRecord | null {
    const cached = this.memory.get(key);
    return cached === undefined ? null : restoreAfterReload(cached);
  }

  private memoryAllowsGeneration(
    accountKey: string,
    authGeneration: string,
  ): boolean {
    return (
      !this.activeMemoryGeneration.has(accountKey) ||
      this.activeMemoryGeneration.get(accountKey) === authGeneration
    );
  }

  private async checkedMemoryResult(
    accountKey: string,
    authGeneration: string,
    key: string,
  ): Promise<ConversationV2PersistenceResult> {
    if (!this.memoryAllowsGeneration(accountKey, authGeneration)) {
      return CONVERSATION_V2_PERSISTENCE_REVOKED;
    }
    if (this.factory === undefined) return this.memoryResult(key);
    const database = await openRevocationDatabase(
      this.factory,
      this.databaseName,
    );
    if (database === null) return null;
    try {
      const transaction = database.transaction(
        [REVOCATIONS_STORE, ACCOUNT_REVOCATION_STATE_STORE],
        'readonly',
      );
      const [revocation, accountState] = await Promise.all([
        requestValue(
          transaction
            .objectStore(REVOCATIONS_STORE)
            .get(revocationKey(accountKey, authGeneration)),
        ),
        requestValue(
          transaction
            .objectStore(ACCOUNT_REVOCATION_STATE_STORE)
            .get(accountKey),
        ),
      ]);
      await transactionDone(transaction);
      if (
        revocation !== undefined ||
        !accountStateAllowsGeneration(accountState, accountKey, authGeneration)
      ) {
        this.revoked.add(generationKey(accountKey, authGeneration));
        this.memory.delete(key);
        this.pending.delete(key);
        return CONVERSATION_V2_PERSISTENCE_REVOKED;
      }
      return this.memoryResult(key);
    } catch {
      return null;
    } finally {
      database.close();
    }
  }

  async get(
    accountKey: string,
    authGeneration: string,
    chatId: string,
  ): Promise<ConversationV2PersistenceResult> {
    const generation = generationKey(accountKey, authGeneration);
    const key = memoryKey(accountKey, authGeneration, chatId);
    if (
      this.revoked.has(generation) ||
      !this.memoryAllowsGeneration(accountKey, authGeneration)
    ) {
      return CONVERSATION_V2_PERSISTENCE_REVOKED;
    }
    if (this.unconfirmed.has(generation)) return null;
    const database = await this.database();
    if (database === null) {
      return this.checkedMemoryResult(accountKey, authGeneration, key);
    }
    try {
      const transaction = database.transaction(
        [RECORDS_STORE, REVOCATIONS_STORE, ACCOUNT_REVOCATION_STATE_STORE],
        'readonly',
      );
      const revokedRequest = transaction
        .objectStore(REVOCATIONS_STORE)
        .get(revocationKey(accountKey, authGeneration));
      const recordRequest = transaction
        .objectStore(RECORDS_STORE)
        .get(recordKey(accountKey, authGeneration, chatId));
      const accountStateRequest = transaction
        .objectStore(ACCOUNT_REVOCATION_STATE_STORE)
        .get(accountKey);
      const [revocation, accountState, stored] = await Promise.all([
        requestValue(revokedRequest),
        requestValue(accountStateRequest),
        requestValue(recordRequest),
      ]);
      await transactionDone(transaction);
      this.recordSuccess();
      if (
        revocation !== undefined ||
        !accountStateAllowsGeneration(accountState, accountKey, authGeneration)
      ) {
        this.revoked.add(generation);
        this.memory.delete(key);
        this.pending.delete(key);
        return CONVERSATION_V2_PERSISTENCE_REVOKED;
      }
      const cached = this.memory.get(key);
      if (!isCacheRecord(stored)) {
        return this.pending.has(key) && cached !== undefined
          ? restoreAfterReload(cached)
          : null;
      }
      const restored = restoreAfterReload(
        this.pending.has(key) && cached !== undefined
          ? mergeCacheRecords(stored, cached)
          : stored,
      );
      this.memory.set(key, restored);
      return restored;
    } catch {
      this.degrade(database);
      return this.checkedMemoryResult(accountKey, authGeneration, key);
    }
  }

  async put(
    record: ConversationV2CacheRecord,
  ): Promise<ConversationV2PersistenceResult> {
    const generation = generationKey(record.accountKey, record.authGeneration);
    const key = memoryKey(
      record.accountKey,
      record.authGeneration,
      record.chatId,
    );
    if (
      this.revoked.has(generation) ||
      !this.memoryAllowsGeneration(record.accountKey, record.authGeneration)
    ) {
      return CONVERSATION_V2_PERSISTENCE_REVOKED;
    }
    const revision = (this.pending.get(key) ?? 0) + 1;
    this.pending.set(key, revision);
    const staged = mergeCacheRecords(this.memory.get(key) ?? null, record);
    this.memory.set(key, staged);
    if (this.unconfirmed.has(generation)) return null;
    const database = await this.database();
    if (database === null) return null;
    try {
      const transaction = database.transaction(
        [RECORDS_STORE, REVOCATIONS_STORE, ACCOUNT_REVOCATION_STATE_STORE],
        'readwrite',
      );
      const revocations = transaction.objectStore(REVOCATIONS_STORE);
      const records = transaction.objectStore(RECORDS_STORE);
      const [revocation, accountState, stored] = await Promise.all([
        requestValue(
          revocations.get(
            revocationKey(record.accountKey, record.authGeneration),
          ),
        ),
        requestValue(
          transaction
            .objectStore(ACCOUNT_REVOCATION_STATE_STORE)
            .get(record.accountKey),
        ),
        requestValue(
          records.get(
            recordKey(record.accountKey, record.authGeneration, record.chatId),
          ),
        ),
      ]);
      let committed: ConversationV2CacheRecord | null = null;
      const generationAllowed =
        revocation === undefined &&
        accountStateAllowsGeneration(
          accountState,
          record.accountKey,
          record.authGeneration,
        );
      if (generationAllowed) {
        const current = isCacheRecord(stored) ? stored : null;
        const merged = mergeCacheRecords(current, staged, true);
        records.put(merged);
        if (this.pending.get(key) === revision) {
          this.memory.set(key, merged);
        } else {
          this.memory.set(
            key,
            mergeCacheRecords(merged, this.memory.get(key) ?? merged),
          );
        }
        committed = merged;
      }
      await transactionDone(transaction);
      this.recordSuccess();
      if (!generationAllowed) {
        this.revoked.add(generation);
        this.memory.delete(key);
        this.pending.delete(key);
        return CONVERSATION_V2_PERSISTENCE_REVOKED;
      }
      if (this.pending.get(key) === revision) this.pending.delete(key);
      return committed;
    } catch {
      this.degrade(database);
      return null;
    }
  }

  async activateAccountGeneration(
    accountKey: string,
    authGeneration: string,
  ): Promise<void> {
    const generation = generationKey(accountKey, authGeneration);
    if (this.revoked.has(generation)) {
      throw new ConversationV2GenerationRevokedError();
    }
    const activation = (this.activationSequence.get(accountKey) ?? 0) + 1;
    this.activationSequence.set(accountKey, activation);
    if (this.factory === undefined) {
      this.activeMemoryGeneration.set(accountKey, authGeneration);
      return;
    }
    const shared = this.closed ? null : this.handle;
    const database =
      shared ?? (await openRevocationDatabase(this.factory, this.databaseName));
    if (this.activationSequence.get(accountKey) !== activation) {
      if (database !== null && database !== shared) database.close();
      return;
    }
    if (database === null) {
      // A slow or failed open never fails the chat (CAN-6871): it opens
      // without the cache for the rest of the page.
      this.unconfirmed.add(generation);
      this.activeMemoryGeneration.set(accountKey, authGeneration);
      return;
    }
    let generationRevoked = false;
    try {
      const transaction = database.transaction(
        [REVOCATIONS_STORE, ACCOUNT_REVOCATION_STATE_STORE],
        'readwrite',
      );
      const accountState: AccountRevocationState = {
        accountKey,
        activeAuthGeneration: authGeneration,
      };
      const revocationRequest = transaction
        .objectStore(REVOCATIONS_STORE)
        .get(revocationKey(accountKey, authGeneration));
      revocationRequest.onsuccess = (): void => {
        if (revocationRequest.result !== undefined) {
          generationRevoked = true;
          return;
        }
        transaction
          .objectStore(ACCOUNT_REVOCATION_STATE_STORE)
          .put(accountState);
      };
      await transactionDone(transaction);
      this.recordSuccess();
    } catch (error) {
      if (database === shared) {
        this.degrade(database);
      } else {
        database.close();
      }
      throw error;
    }
    if (database !== shared) database.close();
    if (generationRevoked) {
      this.revoked.add(generation);
      throw new ConversationV2GenerationRevokedError();
    }
    this.activeMemoryGeneration.set(accountKey, authGeneration);
  }

  uncached(accountKey: string, authGeneration: string): boolean {
    return this.unconfirmed.has(generationKey(accountKey, authGeneration));
  }

  async revokeAccount(
    accountKey: string,
    authGeneration: string,
  ): Promise<void> {
    const generation = generationKey(accountKey, authGeneration);
    const activeMemoryGeneration = this.activeMemoryGeneration.get(accountKey);
    const revokeWholeAccount =
      activeMemoryGeneration === undefined ||
      activeMemoryGeneration === null ||
      activeMemoryGeneration === authGeneration;
    if (revokeWholeAccount) this.activeMemoryGeneration.set(accountKey, null);
    this.revoked.add(generation);
    for (const [key, value] of this.memory) {
      if (
        value.accountKey === accountKey &&
        (revokeWholeAccount || value.authGeneration === authGeneration)
      ) {
        this.revoked.add(generationKey(accountKey, value.authGeneration));
        this.memory.delete(key);
        this.pending.delete(key);
      }
    }
    if (this.factory === undefined) return;
    const shared = this.closed ? null : this.handle;
    const database =
      shared ?? (await openRevocationDatabase(this.factory, this.databaseName));
    if (database === null) {
      throw new Error(
        'Unable to open the conversation cache to revoke account',
      );
    }
    try {
      const transaction = database.transaction(
        [RECORDS_STORE, REVOCATIONS_STORE, ACCOUNT_REVOCATION_STATE_STORE],
        'readwrite',
      );
      const revocation: RevocationRecord = { accountKey, authGeneration };
      transaction.objectStore(REVOCATIONS_STORE).put(revocation);
      const stateStore = transaction.objectStore(
        ACCOUNT_REVOCATION_STATE_STORE,
      );
      const stateRequest = stateStore.get(accountKey);
      stateRequest.onsuccess = (): void => {
        const value = stateRequest.result;
        const activeGeneration =
          isRecord(value) && typeof value.activeAuthGeneration === 'string'
            ? value.activeAuthGeneration
            : null;
        const records = transaction.objectStore(RECORDS_STORE);
        if (activeGeneration !== null && activeGeneration !== authGeneration) {
          void deleteAccountGenerationRecords(
            records,
            accountKey,
            authGeneration,
          ).catch(() => transaction.abort());
          return;
        }
        const accountState: AccountRevocationState = {
          accountKey,
          activeAuthGeneration: null,
        };
        stateStore.put(accountState);
        void deleteAccountRecords(
          records,
          transaction.objectStore(REVOCATIONS_STORE),
          accountKey,
        ).catch(() => transaction.abort());
      };
      await transactionDone(transaction);
    } catch (error) {
      if (database === shared) {
        this.degrade(database);
      } else {
        database.close();
      }
      throw error;
    }
    if (database !== shared) database.close();
  }

  close(): void {
    this.closed = true;
    this.handle?.close();
    this.handle = null;
    if (this.databasePromise !== null) {
      void this.databasePromise.then((database) => database?.close());
    }
    this.databasePromise = Promise.resolve(null);
  }
}

export function createConversationV2Persistence(
  options?: ConversationV2PersistenceOptions,
): ConversationV2Persistence {
  const hasFactoryOption =
    options !== undefined &&
    Object.prototype.hasOwnProperty.call(options, 'indexedDB');
  const factory = hasFactoryOption ? options.indexedDB : globalThis.indexedDB;
  return new BrowserConversationV2Persistence(
    factory,
    options?.databaseName ?? CLOUD_CONVERSATION_V2_DATABASE_NAME,
  );
}

/**
 * One page's conversation cache, leased to each chat's binding (CAN-6863).
 * A binding per chat used to open its own database and run its own
 * read-write activation, several times over on one load. Leases share one
 * database, and an account generation activates once for all of them.
 *
 * Memoizing an activation never outlives its generation: revoking it, a cache
 * read that finds it revoked (another tab, or the account lifecycle, wrote the
 * revocation), or activating another generation of the account forgets it,
 * and a revoked generation is refused before any memo is read. A failed
 * activation is not kept. The database closes when the last lease lets go.
 *
 * A lease counts only once its binding takes it after commit: React may drop
 * a render's memoized lease, so taking one during render could keep the
 * database open for good. Using a lease before it is taken is refused.
 */
export interface ConversationV2PersistenceLease extends ConversationV2Persistence {
  /** Takes the lease after commit. Taking it again does nothing. */
  acquire(): void;
}

export interface SharedConversationV2Persistence {
  lease(): ConversationV2PersistenceLease;
  /** Refuses a generation from now on, even with no lease taken (CAN-6871). */
  markRevoked(accountKey: string, authGeneration: string): void;
}

export function createSharedConversationV2Persistence(
  create: () => ConversationV2Persistence = () =>
    createConversationV2Persistence(),
): SharedConversationV2Persistence {
  let shared: ConversationV2Persistence | null = null;
  let leases = 0;
  const activations = new Map<
    string,
    { readonly accountKey: string; readonly activation: Promise<void> }
  >();
  const revoked = new Set<string>();
  /**
   * Generations this page opened without the cache (CAN-6871). They outlive
   * the backing cache, so a later lease never retries the open before reload.
   */
  const uncached = new Set<string>();
  /** Null, or revoked, for a generation this page holds uncached. */
  const uncachedResult = (
    accountKey: string,
    authGeneration: string,
  ): ConversationV2PersistenceResult =>
    revoked.has(generationKey(accountKey, authGeneration))
      ? CONVERSATION_V2_PERSISTENCE_REVOKED
      : null;
  const isUncached = (accountKey: string, authGeneration: string): boolean =>
    uncached.has(generationKey(accountKey, authGeneration));

  const forgetAccount = (accountKey: string): void => {
    for (const [key, entry] of activations)
      if (entry.accountKey === accountKey) activations.delete(key);
  };
  const markRevoked = (accountKey: string, authGeneration: string): void => {
    revoked.add(generationKey(accountKey, authGeneration));
    forgetAccount(accountKey);
  };
  const observe = (
    accountKey: string,
    authGeneration: string,
    result: ConversationV2PersistenceResult,
  ): ConversationV2PersistenceResult => {
    if (result === CONVERSATION_V2_PERSISTENCE_REVOKED)
      markRevoked(accountKey, authGeneration);
    return result;
  };

  return {
    markRevoked,
    lease: () => {
      let target: ConversationV2Persistence | null = null;
      let released = false;
      const taken = (): ConversationV2Persistence => {
        if (target === null)
          throw new Error(
            'The conversation cache was used before its lease was taken',
          );
        return target;
      };
      return {
        acquire: () => {
          if (target !== null || released) return;
          shared ??= create();
          target = shared;
          leases += 1;
        },
        get: async (accountKey, authGeneration, chatId) =>
          isUncached(accountKey, authGeneration)
            ? uncachedResult(accountKey, authGeneration)
            : observe(
                accountKey,
                authGeneration,
                await taken().get(accountKey, authGeneration, chatId),
              ),
        put: async (record) =>
          isUncached(record.accountKey, record.authGeneration)
            ? uncachedResult(record.accountKey, record.authGeneration)
            : observe(
                record.accountKey,
                record.authGeneration,
                await taken().put(record),
              ),
        activateAccountGeneration: async (accountKey, authGeneration) => {
          const leased = taken();
          const key = generationKey(accountKey, authGeneration);
          if (revoked.has(key))
            throw new ConversationV2GenerationRevokedError();
          if (uncached.has(key)) return;
          const kept = activations.get(key);
          if (kept !== undefined) return kept.activation;
          forgetAccount(accountKey);
          const activation = leased
            .activateAccountGeneration(accountKey, authGeneration)
            .then(() => {
              // A released cache's late timeout says nothing about its
              // replacement.
              if (
                shared === leased &&
                leased.uncached(accountKey, authGeneration)
              )
                uncached.add(key);
            })
            .catch((error: unknown) => {
              if (activations.get(key)?.activation === activation)
                activations.delete(key);
              if (error instanceof ConversationV2GenerationRevokedError)
                markRevoked(accountKey, authGeneration);
              throw error;
            });
          activations.set(key, { accountKey, activation });
          return activation;
        },
        uncached: (accountKey, authGeneration) =>
          isUncached(accountKey, authGeneration) ||
          taken().uncached(accountKey, authGeneration),
        revokeAccount: async (accountKey, authGeneration) => {
          const leased = taken();
          markRevoked(accountKey, authGeneration);
          return leased.revokeAccount(accountKey, authGeneration);
        },
        close: () => {
          if (released) return;
          released = true;
          // A lease never taken was never counted.
          if (target === null) return;
          leases -= 1;
          if (leases > 0 || shared !== target) return;
          shared = null;
          activations.clear();
          target.close();
        },
      };
    },
  };
}

let pageShared: SharedConversationV2Persistence | null = null;

/**
 * The page's one shared cache, not one per mount: the chat bindings unmount
 * when the last chat closes, and a page that opened without the cache stays
 * uncached until reload (CAN-6871). The account lifecycle marks revocations
 * on it even with no chat mounted. The first caller's `create` is kept. The
 * database still closes with the last lease.
 */
export function pageSharedConversationV2Persistence(
  create?: () => ConversationV2Persistence,
): SharedConversationV2Persistence {
  pageShared ??= createSharedConversationV2Persistence(create);
  return pageShared;
}
