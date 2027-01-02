import { createHash, randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  QUEUE_ENTRY_REVISION_CONFLICT_REASON,
  STEER_REQUEUED_REASON,
} from '@canopy/core-runtime/node/chat/host/queue/receipt-reasons';
import {
  assertChatPairingAuthorized,
  CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE,
  ChatDispatchAuthorizationRegistry,
  type ChatPairingCheck,
} from '@canopy/core-runtime/node/chat/queue/chat-dispatch-authorization';
import {
  ChatScopePathEscapeError,
  validateChatScopeIds,
} from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import {
  ChatQueueService,
  ChatTurnBusyError,
  isAutomationRunInput,
  sameDelivery,
  type ChatQueueEntryGuard,
  type ChatQueueSteerResult,
  type ChatQueueOwnershipPort,
  type ChatQueuePersistenceMutation,
  type ChatQueuePersistenceWrite,
  type ChatQueueSubmitOptions,
} from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import { evaluateTurnAdmission } from '@canopy/core-runtime/node/chat/queue/chat-turn-phase';
import { withTurnEnd } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-ends';
import {
  isInputLedger,
  isSteerRestoreIntent,
  queueCopiesTakenByClaims,
} from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import {
  ChatStateRepositoryLoadError,
  ChatStateRevisionConflictError,
} from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { buildUserMessage } from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import {
  IdentifierValidationError,
  isValidId,
  validateId,
} from '@canopy/core-runtime/node/identifiers';
import { worktreeIdForStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { createEmptyPluginSelections } from '@canopy/core-runtime/node/preferences/domain';
import {
  evaluateStorageWrite,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_QUEUE_ENTRY_TEXT_CHUNK,
  CORE_CHAT_QUEUE_SNAPSHOT_UNAVAILABLE,
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  type CanopyInstructionParams,
  type CanopyInstructionResult,
  type CanopyQueryParams,
  type CanopyQueryResult,
  type CoreChatQueueEntryFile,
  type CoreChatQueueKeptWork,
  type VoiceBridgeIdentity,
} from '@canopy/protocol/canopy-core';
import { classifyChatScopeProject } from '@canopy/protocol/chat-targets';
import {
  assertWorkflowMessageFiles,
  assertWorkflowTurnsOpen,
  isWorkflowAssistantProject,
} from './chat-host-workflow-scopes';
import { automationStartNotice } from './chat-automation-run-send';
import {
  isAgentsAnswer,
  isDaemonQueuedAgentRow,
  isWaitingAgentRow,
  withoutAgentSendSetup,
} from './chat-turn-launch-features';
import { stableStringify } from '@canopy/protocol/plans';
import { CHAT_CHANGE_NOT_SAVED_REASON } from '@canopy/core-runtime/node/chat/state/lib/chat-set-model-reducer';
import { CHAT_SEND_NOT_SAVED_REASON } from '@canopy/protocol/remote-control/shell/input-delivery';
import type { DaemonChatBotGate } from './chat-bot-archive-state';
import { REASON_CLOSE_BACKGROUND_WORK } from './chat-host-archive';
import {
  type ChatTurnLaunchAttemptRecord,
  ChatTurnLaunchAttemptsView,
  DAEMON_CHAT_AGENT_SEND_GRANT,
  guardDaemonChatBotStorage,
  isChatScopeWriterLockError,
  resolveDaemonChatStorageDirectory,
  resolveDaemonChatTabsFilePath,
} from './chat-host-ports';
import { STEER_REFUSED } from './chat-host-steer';
import { givenBy } from './chat-turn-given';
import {
  assertHostAttachmentPaths,
  hostAttachmentsOf,
  messageHostAttachments,
  namedHostFiles,
  namesOnlyHeldFiles,
  type ChatHostAttachments,
} from './chat-host-attachments';
import type { DaemonChatFileRoots } from './chat-host-file-roots';
import { storedInstructions } from './chat-host-pending-instructions';
import { cutOffLaunchChatsOf, fencedChatsOf } from './chat-recovery-fences';
import {
  carriedAttemptFields,
  noteWaitingResumesStopped,
} from './chat-turn-attempt-fields';
import {
  holdsQueuedRowFiles,
  queuedRowFiles,
  readableRowFiles,
} from './chat-queued-row-files';
import {
  usageLimitRowIds,
  withUsageLimitReason,
} from './chat-queued-row-sender';
import {
  assertDerivedChatStorageConfined,
  DerivedChatStorageConfinementTransientError,
  unservedScope,
  unwrapCauseChain,
} from './chat-host-reads';
import { chatStorageRefusalIn } from './chat-storage-refusals';
import { desktopSharedPluginSelectionsNormalizer } from './canopy-json-source';
import { pluginSelectionsEqual } from './catalog-selection';
import { withoutRemoteCaller } from './chat-host-lifecycle-remote';
import {
  mintRequeuedAttempt,
  requeuedSteerIds,
  requeueRefusal,
  RequeueRefusedError,
} from './chat-host-requeue';
import {
  assertHoldReleaseTrusted,
  assertRemoteQueueActorTrusted,
  createRemoteQueueHolds,
  openRemoteQueueAction,
} from './chat-host-remote-queue';
import { readDaemonChatCodexBackgroundWork } from './chat-codex-background-work';
import { DaemonRepositoryPortRefusalError } from './chat-repository-port';
import { isDaemonChatSplitLockedError } from './chat-turn-split-lock';
import { restoreTurnLatch } from './chat-turn-start-latch';
import { pairedRequestBinding } from './chat-host-paired-retry';
import {
  DaemonWorkspacePathTransientError,
  DaemonWorkspaceScopeUnservedError,
} from './chat-workspace-port';
import {
  DaemonWorkspacePathConfinementError,
  DaemonWorkspaceS2ScopeUnservedError,
  DaemonWorkspaceWorktreeUnknownError,
} from './chat-workspace-port-s2';

export const DAEMON_CHAT_QUEUE_OPERATIONS = [
  'core.chat.queue.entry.cancel',
  'core.chat.queue.entry.force',
  'core.chat.queue.entry.update',
] as const;

export const DAEMON_CHAT_QUEUE_QUERIES = [
  'core.chat.queue.snapshot.get',
] as const;

export const DAEMON_CHAT_QUEUE_MODULE = 'core.daemon.chat-queue';

export const DAEMON_CHAT_QUEUE_SERVED_UPDATE_MUTATIONS = [
  'edit',
  'move',
  'lock',
] as const;

const CHAT_QUEUE_WRITE_NAMESPACES = [
  'chat_storage_v2',
  'chat_storage_manifests',
] as const;

const REASON_CHAT_CHANGED = 'The chat changed since this command read it.';
const REASON_NOT_SAVED = 'The chat queue change was not saved.';
const REASON_KEY_REUSED =
  'This idempotency key was used with other parameters.';
const REASON_MOVE_BUSY =
  'The queue cannot be reordered while a message is being edited or dispatched';
const REASON_DISPATCH_BUSY = 'The queued message is currently being dispatched';
const REASON_LOCK_UNAVAILABLE = 'This message is no longer available to edit.';
const REASON_LOCK_BUSY = 'Another message operation is in progress';
const REASON_WAITS_FOR_MAIN =
  'This message waits for the desktop app to run it.';

const PORTABLE_REASONS: ReadonlySet<string> = new Set([
  REASON_CHAT_CHANGED,
  REASON_NOT_SAVED,
  REASON_KEY_REUSED,
  REASON_MOVE_BUSY,
  REASON_DISPATCH_BUSY,
  REASON_LOCK_UNAVAILABLE,
  REASON_LOCK_BUSY,
  REASON_WAITS_FOR_MAIN,
  QUEUE_ENTRY_REVISION_CONFLICT_REASON,
  STEER_REFUSED,
]);

const LIVE_TURN_STATUSES: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

const MAX_BOUND_COMMAND_KEYS = 4_096;

const MAX_TEXT_LENGTH = 512 * 1024;

type CancelParams = CanopyInstructionParams<'core.chat.queue.entry.cancel'>;
type UpdateParams = CanopyInstructionParams<'core.chat.queue.entry.update'>;
type ForceParams = CanopyInstructionParams<'core.chat.queue.entry.force'>;
type QueueParams = CancelParams | UpdateParams | ForceParams;
type SnapshotParams = CanopyQueryParams<'core.chat.queue.snapshot.get'>;
type SnapshotResult = CanopyQueryResult<'core.chat.queue.snapshot.get'>;

const HOST_ATTACHMENT_FIELDS = [
  'attachmentPaths',
  'fileReferences',
  'attachmentPromptContexts',
] as const;

const ENTRY_READ_FIELDS = [
  'supersedesUserMessageId',
  'editLocked',
  'promptSource',
  'inputMode',
  'waitingReason',
] as const;

function entryTextChunk(
  result: SnapshotResult,
  entry: NonNullable<SnapshotParams['entry']>,
  files?: readonly CoreChatQueueEntryFile[],
): SnapshotResult {
  const snapshot = result.snapshots.find(
    ({ chatId }) => chatId === entry.chatId,
  );
  const row = snapshot?.queue.find((candidate) =>
    entry.entryId !== undefined
      ? candidate.id === entry.entryId
      : candidate.supersedesUserMessageId === entry.messageId,
  );
  if (!snapshot || !row) return { snapshots: [] };
  const hasAttachments =
    row.hasAttachments === true ||
    HOST_ATTACHMENT_FIELDS.some((field) => {
      const value = row[field];
      return Array.isArray(value) && value.length > 0;
    });
  const start = Math.min(entry.textOffset ?? 0, row.text.length);
  let end = Math.min(start + CORE_CHAT_QUEUE_ENTRY_TEXT_CHUNK, row.text.length);
  const last = row.text.charCodeAt(end - 1);
  if (
    end < row.text.length &&
    end > start + 1 &&
    last >= 0xd800 &&
    last <= 0xdbff
  )
    end -= 1;
  return {
    snapshots: [
      {
        ...snapshot,
        queue: [
          {
            id: row.id,
            text: row.text.slice(start, end),
            enqueuedAtMs: row.enqueuedAtMs,
            ...(typeof row.revision === 'number' && {
              revision: row.revision,
            }),
            ...Object.fromEntries(
              ENTRY_READ_FIELDS.flatMap((field) => {
                const value = row[field];
                return typeof value === 'boolean' || typeof value === 'string'
                  ? [[field, value] as const]
                  : [];
              }),
            ),
            ...(hasAttachments && { hasAttachments: true as const }),
            textOffset: start,
            textLength: row.text.length,
            ...(files && files.length > 0 && { files: [...files] }),
            ...(files?.length === 0 &&
              holdsQueuedRowFiles(row) && { filesWithheld: true as const }),
          },
        ],
      },
    ],
  };
}

async function entryFilesForMain(
  repository: ChatStateV2Repository,
  scope: ScopeKey,
  entry: NonNullable<SnapshotParams['entry']>,
): Promise<readonly CoreChatQueueEntryFile[]> {
  try {
    const state = await repository.getState(
      scope,
      { chatIds: [entry.chatId] },
      { initializeIfMissing: false },
    );
    const row = state.runtimeByChatId[entry.chatId]?.queuedMessages?.find(
      ({ id, request }) =>
        entry.entryId !== undefined
          ? id === entry.entryId
          : request.userMessageId === entry.messageId,
    );
    if (!row) return [];
    const record = new ChatTurnLaunchAttemptsView(
      await repository.getTurnLaunchAttempts(scope),
      0,
    ).forMessage(entry.chatId, row.request.userMessageId);
    if (
      record?.state !== 'admitted' ||
      record.claim ||
      !record.queuedBehindHost ||
      record.queueEntryId !== row.id
    )
      return [];
    return readableRowFiles(queuedRowFiles(record, row.request)) ?? [];
  } catch {
    return [];
  }
}

function projectQueueSnapshots(
  snapshots: ReturnType<ChatQueueService['getWorktreeSnapshots']>,
  writer: boolean,
): SnapshotResult {
  const plain = JSON.parse(
    JSON.stringify(snapshots),
  ) as SnapshotResult['snapshots'];
  if (writer) return { snapshots: plain };
  return {
    snapshots: plain.map((snapshot) => ({
      ...snapshot,
      queue: snapshot.queue.map((row) => {
        const kept: Record<string, unknown> = { ...row };
        let hasAttachments = false;
        for (const field of HOST_ATTACHMENT_FIELDS) {
          const value = kept[field];
          if (Array.isArray(value) && value.length > 0) hasAttachments = true;
          delete kept[field];
        }
        return {
          ...(kept as typeof row),
          ...(hasAttachments ? { hasAttachments: true as const } : {}),
        };
      }),
    })),
  };
}
type QueueResult = CanopyInstructionResult<'core.chat.queue.entry.cancel'>;
type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PersistedTab = ChatState['tabsFile']['tabs'][number];
type PersistedMessage = PersistedTab['messages'][number];
type PersistedPendingQuestion = NonNullable<
  ChatState['tabsFile']['pendingQuestions']
>[number];
type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type PersistedHostQueuedMessage = NonNullable<
  ChatState['runtimeByChatId'][string]['queuedMessages']
>[number];
export type DaemonChatQueuedRow = PersistedHostQueuedMessage;

export function isDaemonChatQueuedRow(
  value: unknown,
): value is DaemonChatQueuedRow {
  if (!isPlainRecord(value)) return false;
  const { id, origin, enqueuedAtMs, request } = value;
  if (
    typeof id !== 'string' ||
    (origin !== 'desktop' && origin !== 'portal') ||
    typeof enqueuedAtMs !== 'number' ||
    !isPlainRecord(request)
  )
    return false;
  return (
    ['projectId', 'worktreeId', 'chatId', 'userMessageId', 'text'] as const
  ).every((field) => typeof request[field] === 'string');
}
type ChatSendMessageRequest = PersistedHostQueuedMessage['request'];
type ChatQueueTarget = Parameters<ChatQueueService['cancel']>[0];

export interface DaemonChatQueueHandle {
  readonly service: ChatQueueService;
  dispose(): void;
}

type ChatQueueDependencies = ConstructorParameters<typeof ChatQueueService>[0];

export interface DaemonChatQueueExecutionSeam {
  readonly onSenderHold?: ChatQueueDependencies['onSenderHold'];
  readonly onNoDispatch?: ChatQueueDependencies['onNoDispatch'];
  readonly onDequeue?: ChatQueueDependencies['onDequeue'];
  readonly onDrain?: ChatQueueDependencies['onDrain'];
  readonly ownerAtEdit?: ChatQueueDependencies['ownerAtEdit'];
  readonly editsKeepAnyAttempt?: true;
  readonly returnInterrupted?: (
    scope: ScopeKey,
    chatId?: string,
  ) => Promise<void>;
  readonly dispatch: ChatQueueDependencies['dispatch'];
  readonly cancel: ChatQueueDependencies['cancel'];
  readonly hasActiveProviderTurn: ChatQueueDependencies['hasActiveProviderTurn'];
  readonly isChatSessionLost?: ChatQueueDependencies['isChatSessionLost'];
  readonly waitsForMain?: (error: unknown) => boolean;
  readonly isTurnHeldForBackgroundWork?: (error: unknown) => boolean;
}

export interface DaemonChatQueueServiceOptions {
  readonly onRowsChanged?: () => void;
  readonly repository: ChatStateV2Repository;
  readonly onMainRowChanged?: (
    target: ChatQueueTarget,
    attemptRef: string,
  ) => void;
  readonly offersServed?: boolean;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
  readonly execution?: DaemonChatQueueExecutionSeam;
  readonly steer?: ChatQueueDependencies['steerQueued'];
  readonly releaseWatcherAuthority?: (deliveryId: string) => void;
  readonly ownership?: ChatQueueOwnershipPort;
  readonly isLiveRemoteRow?: (rowId: string) => boolean;
  readonly onExternalRetryParked?: (rowId: string) => void;
  readonly onStoppedRestore?: ChatQueueDependencies['onStoppedRestore'];
  readonly holdsHostDelivery?: ChatQueueDependencies['holdsHostDelivery'];
  readonly holdQueuedReply?: ChatQueueDependencies['holdQueuedReply'];
  readonly drainHoldMs?: ChatQueueDependencies['drainHoldMs'];
  readonly selectAfterSenderHold?: ChatQueueDependencies['selectAfterSenderHold'];
  readonly isRefusedRow?: ChatQueueDependencies['isRefusedRow'];
  readonly isDelegationDeliveryActive?: ChatQueueDependencies['isDelegationDeliveryActive'];
  readonly hasNativeBackgroundWork?: (target: ChatQueueTarget) => boolean;
  readonly memoryHold?: ChatQueueDependencies['memoryHold'];
}

export interface DaemonChatCommandFingerprintClaim {
  settle(): void;
  release(): void;
}

export interface DaemonChatCommandFingerprints {
  claim(key: string, fingerprint: string): DaemonChatCommandFingerprintClaim;
}

export interface DaemonChatQueueModuleOptions {
  readonly liveExecution?: {
    readonly ownershipKnown: (target: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    }) => Promise<boolean>;
    readonly runningTurnId?: (target: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    }) => string | undefined;
    readonly noteEndedByPerson?: (target: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    }) => void;
  };
  readonly runningTurns?: (
    scope: ScopeKey,
  ) => readonly { readonly chatId: string; readonly userMessageId: string }[];
  readonly keptWork?: (scope: ScopeKey) => readonly CoreChatQueueKeptWork[];
  readonly botGate?: DaemonChatBotGate;
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly getQueue: () => ChatQueueService | undefined;
  readonly onError?: (error: unknown, context: string) => void;
  readonly fileRoots?: DaemonChatFileRoots;
  readonly remotePaired?: (bridge: VoiceBridgeIdentity) => Promise<boolean>;
  readonly offersServed?: boolean;
  readonly onMainLost?: (listener: () => void) => void;
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly now?: () => number;
  readonly commandFingerprints?: DaemonChatCommandFingerprints;
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
  readonly admitHydration?: (
    scope: ScopeKey,
    hydrate: () => Promise<void>,
  ) => Promise<boolean>;
}

function editFilesUntrusted(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Files cannot be added to this queued message.',
    details: {
      reason: 'host_send_untrusted',
      operation: 'core.chat.queue.entry.update',
    },
    retry: { kind: 'never' },
  });
}

async function assertEditFiles(
  repository: ChatStateV2Repository,
  fileRoots: DaemonChatFileRoots | undefined,
  scope: ScopeKey,
  row: { readonly chatId: string; readonly entryId: string },
  files: ChatHostAttachments,
): Promise<void> {
  const { records } = new ChatTurnLaunchAttemptsView(
    await repository.getTurnLaunchAttempts(scope),
    0,
  ).toLedger();
  const { runtimeByChatId } = await repository.getState(scope, {
    chatIds: [row.chatId],
  });
  const request = runtimeByChatId[row.chatId]?.queuedMessages?.find(
    ({ id }) => id === row.entryId,
  )?.request;
  const fromAnother =
    request?.remoteInput === true ||
    (request?.agentSent !== undefined && request.agentSent !== null) ||
    records.some(
      (record) =>
        record.chatId === row.chatId &&
        record.queueEntryId === row.entryId &&
        (record.pairedSender ??
          record.remoteBridge ??
          record.agentSend ??
          record.agentSent) !== undefined,
    );
  if (fromAnother && !namesOnlyHeldFiles(files, hostAttachmentsOf(request)))
    throw editFilesUntrusted();
  if (isWorkflowAssistantProject(scope.projectId))
    assertWorkflowMessageFiles(files);
  else await assertHostAttachmentPaths(fileRoots, scope, files);
}

async function assertEditLeavesFiles(
  repository: ChatStateV2Repository,
  scope: ScopeKey,
  row: { readonly chatId: string; readonly entryId: string },
  files: ChatHostAttachments | 'kept' | undefined,
): Promise<void> {
  const { runtimeByChatId } = await repository.getState(scope, {
    chatIds: [row.chatId],
  });
  const request = runtimeByChatId[row.chatId]?.queuedMessages?.find(
    ({ id }) => id === row.entryId,
  )?.request;
  if (request && !namedHostFiles(files === 'kept' ? request : files))
    throw invalid('A queued message needs text or a file.');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function queueRequestFingerprint(
  operation: (typeof DAEMON_CHAT_QUEUE_OPERATIONS)[number],
  params: QueueParams,
): string {
  const { _meta: _ignored, remoteActor: _actor, ...canonical } = params;
  void _ignored;
  void _actor;
  return createHash('sha256')
    .update(stableStringify([operation, canonical]) ?? 'null')
    .digest('hex');
}

function commandFingerprintKeyAndHash(
  operation: string,
  params: unknown,
): { readonly key: string; readonly fingerprint: string } | null {
  if (!isPlainRecord(params)) return null;
  if (operation === 'core.chat.send.supersede') return null;
  const commandId = params['commandId'];
  if (typeof commandId !== 'string' || commandId.length === 0) return null;
  const meta = params['_meta'];
  if (isPlainRecord(meta) && meta['idempotencyKey'] !== commandId) {
    return null;
  }
  let projectId: string | undefined;
  let worktreeId: string | undefined;
  const scope = params['scope'];
  if (isPlainRecord(scope)) {
    if (
      typeof scope['workspaceId'] === 'string' &&
      typeof scope['worktreeId'] === 'string'
    ) {
      projectId = scope['workspaceId'];
      worktreeId = scope['worktreeId'];
    }
  } else if (
    typeof params['projectId'] === 'string' &&
    typeof params['worktreeId'] === 'string'
  ) {
    projectId = params['projectId'];
    worktreeId = params['worktreeId'];
  }
  if (projectId === undefined || worktreeId === undefined) return null;
  const { _meta: _ignored, ...canonical } = params;
  void _ignored;
  if (operation === 'core.chat.message.send') {
    delete canonical['launchIntent'];
    delete canonical['expectedTurnRunId'];
    delete canonical['pendingSystemInstructionIds'];
  }
  if (operation.startsWith('core.chat.queue.entry.'))
    delete canonical['remoteActor'];
  const key = JSON.stringify([projectId, worktreeId, commandId]);
  const bound =
    operation === 'core.chat.message.send'
      ? pairedRequestBinding(withoutAgentSendSetup(canonical))
      : canonical;
  const fingerprint = createHash('sha256')
    .update(
      stableStringify([operation, withoutRemoteCaller(operation, bound)]) ??
        'null',
    )
    .digest('hex');
  return { key, fingerprint };
}

export function createDaemonChatCommandFingerprints(): DaemonChatCommandFingerprints {
  const entries = new Map<
    string,
    { readonly fingerprint: string; holders: number; settled: boolean }
  >();
  return {
    claim: (key, fingerprint): DaemonChatCommandFingerprintClaim => {
      let entry = entries.get(key);
      if (entry && entry.fingerprint !== fingerprint) {
        throw new CanopyOperationError({
          kind: 'conflict',
          message: REASON_KEY_REUSED,
          retry: { kind: 'never' },
        });
      }
      entries.delete(key);
      entry ??= { fingerprint, holders: 0, settled: false };
      entry.holders += 1;
      entries.set(key, entry);
      for (const oldest of entries.keys()) {
        if (entries.size <= MAX_BOUND_COMMAND_KEYS) break;
        const candidate = entries.get(oldest);
        if (candidate && candidate.holders === 0) {
          entries.delete(oldest);
        }
      }
      for (const oldest of entries.keys()) {
        if (entries.size <= MAX_BOUND_COMMAND_KEYS) break;
        entries.delete(oldest);
      }
      const held = entry;
      let finished = false;
      return {
        settle: (): void => {
          if (finished) return;
          finished = true;
          held.holders = Math.max(0, held.holders - 1);
          held.settled = true;
        },
        release: (): void => {
          if (finished) return;
          finished = true;
          held.holders = Math.max(0, held.holders - 1);
          if (
            held.holders === 0 &&
            !held.settled &&
            entries.get(key) === held
          ) {
            entries.delete(key);
          }
        },
      };
    },
  };
}

export function wrapChatModuleWithSharedCommandFingerprints(
  module: RuntimeModule,
  commandFingerprints: DaemonChatCommandFingerprints,
): RuntimeModule {
  const wrappedInstructions: Record<
    string,
    RuntimeModule['handlers']['instructions'][string]
  > = {};
  for (const [operation, handler] of Object.entries(
    module.handlers.instructions,
  )) {
    wrappedInstructions[operation] = async (
      params: unknown,
      context: CanopyHandlerContext,
    ): Promise<unknown> => {
      const parsed = commandFingerprintKeyAndHash(operation, params);
      if (!parsed) {
        return handler(params, context);
      }
      const claim = commandFingerprints.claim(parsed.key, parsed.fingerprint);
      try {
        const result = await handler(params, context);
        if (
          isPlainRecord(result) &&
          (result['outcome'] === 'conflict' ||
            result['reason'] === REASON_CLOSE_BACKGROUND_WORK ||
            (result['outcome'] === 'rejected' &&
              (result['reason'] === CHAT_SEND_NOT_SAVED_REASON ||
                (operation === 'core.chat.create' &&
                  result['reason'] === CHAT_CHANGE_NOT_SAVED_REASON))))
        ) {
          claim.release();
        } else {
          claim.settle();
        }
        return result;
      } catch (error) {
        claim.release();
        throw error;
      }
    };
  }
  return {
    ...module,
    handlers: {
      ...module.handlers,
      instructions: wrappedInstructions,
    },
  };
}

function unavailable(
  reason: string,
  message: string,
  details: Record<string, string | string[]> = {},
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason, ...details },
    retry: { kind: 'never' },
  });
}

function executionUncomposedError(message: string): CanopyOperationError {
  return unavailable('execution_uncomposed', message);
}

function invalid(message: string): CanopyOperationError {
  return canopyInvalidArgumentError(message);
}

function readId(value: string, label: string): string {
  try {
    validateId(value, label);
  } catch {
    throw invalid(`Invalid ${label}.`);
  }
  return value;
}

function assertScopeServed(scope: ScopeKey): void {
  assertWorkflowTurnsOpen(scope);
}

export function chatTurnNotEndedError(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.chat.busy',
      message:
        'The running turn has not ended yet, so this message was not sent. It is still in the queue.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

const isTurnNotEndedRefusal = (error: unknown): boolean =>
  error instanceof CanopyOperationError &&
  error.payload.code === 'core.chat.busy';

const waitingRowIds = (
  queue: ChatQueueService,
  target: ChatQueueTarget,
): readonly string[] =>
  queue
    .getWorktreeSnapshots(target.projectId, target.worktreeId)
    .find(({ chatId }) => chatId === target.chatId)
    ?.queue.map(({ id }) => id) ?? [];

async function putFirst(
  queue: ChatQueueService,
  target: ChatQueueTarget,
  entryId: string,
  canCommit: ChatPairingCheck | undefined,
): Promise<void> {
  const [first] = waitingRowIds(queue, target);
  if (first === undefined || first === entryId) return;
  await queue
    .move(target, entryId, first, undefined, undefined, canCommit)
    .catch(() => undefined);
}

function isWaitForMainRefusal(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const { code, details } = error.payload;
  return (
    code === 'core.chat.turn.launch.refused' &&
    typeof details === 'object' &&
    details !== null &&
    'reason' in details &&
    details.reason === 'host_unavailable'
  );
}

function portableReason(
  outcome: string,
  reason: string | undefined,
): string | undefined {
  if (reason !== undefined && PORTABLE_REASONS.has(reason)) return reason;
  if (outcome === 'conflict') return REASON_CHAT_CHANGED;
  if (outcome === 'rejected') return REASON_NOT_SAVED;
  return undefined;
}

function portableLockErrorReason(error: unknown): string {
  if (error instanceof Error) {
    if (error.message === REASON_LOCK_BUSY) return REASON_LOCK_BUSY;
    if (error.message === REASON_LOCK_UNAVAILABLE)
      return REASON_LOCK_UNAVAILABLE;
  }
  return REASON_LOCK_UNAVAILABLE;
}

function translateQueueStorageError(
  error: unknown,
): CanopyOperationError | null {
  for (const candidate of unwrapCauseChain(error)) {
    if (candidate instanceof CanopyOperationError) return candidate;
    if (
      candidate instanceof DaemonWorkspaceScopeUnservedError ||
      candidate instanceof DaemonWorkspaceS2ScopeUnservedError
    ) {
      return unservedScope(candidate.code, error);
    }
    if (candidate instanceof DaemonRepositoryPortRefusalError) {
      if (candidate.code === 'invalid_project_id') {
        return invalid('Invalid chat workspace identifier.');
      }
      return unservedScope(candidate.code, error);
    }
    if (candidate instanceof DaemonWorkspaceWorktreeUnknownError) {
      if (candidate.code === 'invalid_worktree_id') {
        return invalid('Invalid chat worktree identifier.');
      }
      if (candidate.code === 'worktree_unknown') {
        return new CanopyOperationError(
          {
            kind: 'not_found',
            message: 'Chat worktree scope was not found.',
            retry: { kind: 'never' },
          },
          error,
        );
      }
      return new CanopyOperationError(
        {
          kind: 'failed_precondition',
          message: 'Workspace worktree registry is unreadable.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (
      candidate instanceof DaemonWorkspacePathTransientError ||
      candidate instanceof DerivedChatStorageConfinementTransientError
    ) {
      return new CanopyOperationError(
        {
          kind: 'unavailable',
          message: 'Chat storage is temporarily unavailable.',
          retry: { kind: 'same_idempotency_key', delayMs: 1_000 },
        },
        error,
      );
    }
    if (
      candidate instanceof IdentifierValidationError ||
      candidate instanceof ChatScopePathEscapeError ||
      candidate instanceof DaemonWorkspacePathConfinementError ||
      (candidate instanceof Error &&
        candidate.message === 'W5 record workspace ID is invalid')
    ) {
      return invalid('Invalid chat scope identifier.');
    }
    if (candidate instanceof StorageWriteRefusedError) {
      return new CanopyOperationError(
        {
          kind: 'failed_precondition',
          message: 'Chat storage writes are refused for this host.',
          details: { reason: candidate.reason },
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (isChatScopeWriterLockError(candidate)) {
      return new CanopyOperationError(
        {
          kind: 'unavailable',
          message: 'Chat storage writer lock is unavailable.',
          details: { reason: candidate.code },
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (
      candidate instanceof ChatStateRepositoryLoadError &&
      !chatStorageRefusalIn(candidate)
    ) {
      return new CanopyOperationError(
        {
          kind: 'unavailable',
          message: 'Chat storage could not be loaded.',
          ...(candidate.lasting && {
            details: { reason: 'chat_storage_unreadable' },
          }),
          retry: { kind: 'never' },
        },
        error,
      );
    }
  }
  return null;
}

export const questionIdIsShared = (
  questions: readonly PersistedPendingQuestion[] | undefined,
  requestId: string,
): boolean =>
  (questions ?? []).filter((question) => question.requestId === requestId)
    .length > 1;

export const REASON_QUESTION_SHARED =
  'Two chats in this workspace hold this question, so nothing was saved.';

export function asyncAnswerOwner(
  question: PersistedPendingQuestion,
): string | undefined {
  if (question.answeredAt === undefined || question.dismissedAt !== undefined)
    return undefined;
  const id: unknown = Reflect.get(question, 'answerUserMessageId');
  return typeof id === 'string' ? id : undefined;
}

export function formatAsyncAnswers(
  answers: readonly {
    readonly question: string;
    readonly selectedOptions: readonly string[];
    readonly freeformText?: string;
  }[],
): string {
  return answers
    .map(
      (answer) =>
        `Q: ${answer.question}\nA: ${answer.selectedOptions.join(', ')}` +
        (answer.freeformText ? `\nAdditional: ${answer.freeformText}` : ''),
    )
    .join('\n\n');
}

function isAnswerPrompt(
  prompt: PersistedMessage | undefined,
  card: PersistedPendingQuestion,
  fromQueue: boolean,
  byAgent: PersistedMessage['agentSent'],
): boolean {
  const [block, ...others] = prompt?.blocks ?? [];
  if (
    !prompt ||
    prompt.role !== 'user' ||
    prompt.cancelled ||
    stableStringify(prompt.agentSent) !== stableStringify(byAgent) ||
    prompt.watcherFired !== undefined ||
    prompt.autoResume !== undefined ||
    (byAgent === undefined &&
      prompt.userMessageSource !== undefined &&
      prompt.userMessageSource !== 'human') ||
    others.length > 0 ||
    block?.type !== 'text'
  )
    return false;
  const answer = block.asyncQuestionAnswer;
  if (fromQueue && answer === undefined)
    return (
      card.answers !== undefined &&
      block.text === formatAsyncAnswers(card.answers)
    );
  return (
    answer?.startsTurn === true &&
    answer.requestId === card.requestId &&
    block.text === formatAsyncAnswers(answer.answers) &&
    stableStringify(answer.answers) === stableStringify(card.answers)
  );
}

export function reopenAsyncQuestionMutations(
  pendingQuestions: readonly PersistedPendingQuestion[] | undefined,
  chatId: string,
  questionId: string,
): ChatMutation[] {
  const answeredQuestion = pendingQuestions?.find(
    (question) =>
      question.requestId === questionId &&
      question.chatId === chatId &&
      question.delivery === 'async' &&
      question.answeredAt !== undefined,
  );
  if (!answeredQuestion) return [];
  const {
    answeredAt: _answeredAt,
    answers: _answers,
    dismissedAt: _dismissedAt,
    ...pendingQuestion
  } = answeredQuestion;
  void _answeredAt;
  void _answers;
  void _dismissedAt;
  return [{ type: 'pending_question.upserted', question: pendingQuestion }];
}

export function reopenOwnedAsyncAnswerMutations(
  pendingQuestions: readonly PersistedPendingQuestion[] | undefined,
  chatId: string,
  request: {
    readonly asyncQuestionId?: string;
    readonly userMessageId: string;
  },
): ChatMutation[] {
  const questionId = request.asyncQuestionId;
  if (questionId === undefined) return [];
  const owned = pendingQuestions?.some(
    (question) =>
      question.requestId === questionId &&
      question.chatId === chatId &&
      Reflect.get(question, 'answerUserMessageId') === request.userMessageId,
  );
  return owned
    ? reopenAsyncQuestionMutations(pendingQuestions, chatId, questionId)
    : [];
}

function reopenAnswerOfMessageMutations(
  pendingQuestions: readonly PersistedPendingQuestion[] | undefined,
  chatId: string,
  messageId: string,
  prompt: PersistedMessage | undefined,
  fromQueue: boolean,
  byAgent?: PersistedMessage['agentSent'],
): ChatMutation[] {
  const card = pendingQuestions?.find(
    (question) =>
      question.chatId === chatId &&
      question.delivery === 'async' &&
      asyncAnswerOwner(question) === messageId,
  );
  return card && isAnswerPrompt(prompt, card, fromQueue, byAgent)
    ? reopenAsyncQuestionMutations(pendingQuestions, chatId, card.requestId)
    : [];
}

export function unclaimedAnswerMutations(
  state: ChatState,
  view: ChatTurnLaunchAttemptsView,
  record: ChatTurnLaunchAttemptRecord,
): ChatMutation[] {
  if (
    record.state !== 'admitted' ||
    record.claim !== undefined ||
    record.stopRequestId !== undefined ||
    record.outcome !== undefined ||
    record.newChatStartedAt !== undefined ||
    record.sessionUnsaved !== undefined ||
    record.queuedBehindHost !== undefined ||
    record.takenRow !== undefined ||
    record.pairedSender !== undefined ||
    record.remoteBridge !== undefined
  )
    return [];
  return endWithUnrunAnswer(state, view, record, []);
}

function leftQueue(
  state: ChatState,
  { chatId, messageId, queueEntryId, claim }: ChatTurnLaunchAttemptRecord,
): boolean {
  return (
    claim?.host === 'electron_main' &&
    !state.runtimeByChatId[chatId]?.queuedMessages?.some(
      ({ id, request }) =>
        id === queueEntryId || request.userMessageId === messageId,
    )
  );
}

function withoutAnchor(
  mutation: ChatMutation,
  messageId: string,
): ChatMutation {
  if (
    mutation.type !== 'message.upserted' ||
    mutation.afterMessageId !== messageId
  )
    return mutation;
  const { afterMessageId: _removed, ...row } = mutation;
  void _removed;
  return row;
}

export function endWithUnrunAnswer(
  state: ChatState,
  view: ChatTurnLaunchAttemptsView,
  record: ChatTurnLaunchAttemptRecord,
  ended: ChatMutation[],
  keepsReason = false,
): ChatMutation[] {
  const { chatId, messageId, attemptRef } = record;
  if (
    (record.queueEntryId !== undefined && !leftQueue(state, record)) ||
    record.stagedTextDigest !== undefined ||
    record.agentSend !== undefined ||
    (record.agentSent !== undefined && !isAgentsAnswer(record)) ||
    record.promptAcceptedKey !== undefined ||
    record.providerSession !== undefined ||
    record.eventNamespace !== 'initial'
  )
    return ended;
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  const reopen = reopenAnswerOfMessageMutations(
    state.tabsFile.pendingQuestions,
    chatId,
    messageId,
    tab?.kind === 'file'
      ? undefined
      : tab?.messages.find(({ id }) => id === messageId),
    record.queueEntryId !== undefined,
    record.agentSent,
  );
  if (!reopen.length) return ended;
  if (
    !tab ||
    tab.kind === 'file' ||
    tab.lastAcceptedUserMessageId === messageId ||
    view.forMessage(chatId, messageId)?.attemptRef !== attemptRef ||
    view
      .toLedger()
      .records.some(
        (other) =>
          other.chatId === chatId &&
          other.messageId === messageId &&
          other.attemptRef !== attemptRef &&
          !(
            record.queueEntryId !== undefined &&
            other.state === 'stopped' &&
            other.requeuedAs !== undefined &&
            other.promptAcceptedKey === undefined
          ),
      )
  )
    return ended;
  const kept = ended.filter(
    (m) =>
      m.type !== 'message.upserted' ||
      m.afterMessageId !== messageId ||
      !m.message.blocks.some((block) => block.type === 'turn_timer'),
  );
  return [
    ...(keepsReason ? kept.map((m) => withoutAnchor(m, messageId)) : kept),
    { type: 'message.removed', chatId, messageId },
    ...reopen,
    ...restoreTurnLatch(state, chatId, record.priorRemoteTurnLatch),
  ];
}

function buildRestoredUserMessage(
  request: ChatSendMessageRequest,
  existingMessage: Pick<
    PersistedMessage,
    | 'timestamp'
    | 'handoffPending'
    | 'voiceHandoff'
    | 'continuesAutomated'
    | 'botModeOriginsUnrecorded'
  >,
): PersistedMessage {
  const restored = buildUserMessage(request, existingMessage.timestamp);
  return {
    ...restored,
    ...(existingMessage.botModeOriginsUnrecorded &&
    restored.botModeOrigins === undefined
      ? { botModeOriginsUnrecorded: true as const }
      : {}),
    ...(existingMessage.handoffPending
      ? { handoffPending: true as const }
      : {}),
    ...(existingMessage.voiceHandoff ? { voiceHandoff: true as const } : {}),
    ...(existingMessage.continuesAutomated
      ? { continuesAutomated: true as const }
      : {}),
  };
}

export function isHiddenQueueRow(
  request: Pick<
    ChatSendMessageRequest,
    'internalRow' | 'managedDelegationDeliveryId'
  >,
): boolean {
  return (
    request.internalRow !== undefined || !!request.managedDelegationDeliveryId
  );
}

export function runsAfterQueuedRow(
  runtime: ChatState['runtimeByChatId'][string] | undefined,
  messageId: string,
): boolean {
  const order = runtime?.queuedMessageIds ?? [];
  const head = runtime?.queuedMessages?.find(
    ({ dispatching, id }) => dispatching && !order.includes(id),
  );
  const rows = new Map(
    (runtime?.queuedMessages ?? []).map((row) => [row.id, row.request]),
  );
  for (const id of head ? [head.id, ...order] : order) {
    const request = rows.get(id);
    if (request?.userMessageId === messageId) return false;
    if (request && !isHostDelivery(request) && request.remoteInput !== true)
      return true;
  }
  return false;
}

type QueuedAttempt = {
  readonly chatId: string;
  readonly messageId: string;
  readonly queueEntryId?: string;
  readonly voiceHandoff?: true;
  readonly continuesAutomated?: true;
} & Pick<
  ChatTurnLaunchAttemptRecord,
  | 'agentSend'
  | 'queuedBehindHost'
  | 'stagedTextDigest'
  | 'scoped'
  | 'remoteBridge'
>;

export function compareChatStorage(
  one: ScopeKey,
  other: ScopeKey,
): 'same' | 'other' | 'unresolved' {
  if (one.projectId !== other.projectId) return 'other';
  if (one.worktreeId === other.worktreeId) return 'same';
  try {
    return resolveDaemonChatStorageDirectory(one.projectId, one.worktreeId) ===
      resolveDaemonChatStorageDirectory(other.projectId, other.worktreeId)
      ? 'same'
      : 'other';
  } catch {
    return 'unresolved';
  }
}

export function sameChatStorage(one: ScopeKey, other: ScopeKey): boolean {
  return compareChatStorage(one, other) === 'same';
}

export function queuedRowForAttempt(
  current: ChatState,
  scope: ScopeKey,
  { chatId, messageId, queueEntryId }: QueuedAttempt,
): DaemonChatQueuedRow | undefined {
  return current.runtimeByChatId[chatId]?.queuedMessages?.find(
    ({ id, request }) =>
      id === queueEntryId &&
      request.chatId === chatId &&
      request.userMessageId === messageId &&
      sameChatStorage(request, scope),
  );
}

export function unmatchedRowForAttempt(
  current: ChatState,
  scope: ScopeKey,
  attempt: QueuedAttempt,
): DaemonChatQueuedRow | undefined {
  const row = current.runtimeByChatId[attempt.chatId]?.queuedMessages?.find(
    ({ id }) => id === attempt.queueEntryId,
  );
  return row && !queuedRowForAttempt(current, scope, attempt) ? row : undefined;
}

export function queuedPromptMutations(
  current: ChatState,
  scope: ScopeKey,
  attempt: QueuedAttempt,
  action: 'launch' | 'fail',
  sender?: Pick<
    PersistedMessage,
    'botModeOrigins' | 'botModeOriginsUnrecorded' | 'watcherFired'
  >,
): ChatMutation[] {
  const { chatId, messageId, queueEntryId } = attempt;
  if (!queueEntryId) return [];
  const tab = current.tabsFile.tabs.find(
    (t) => t.id === chatId && t.kind !== 'file',
  );
  const runtime = current.runtimeByChatId[chatId];
  const row = queuedRowForAttempt(current, scope, attempt);
  if (!tab || !runtime || !row) return [];
  if (action === 'fail' && isHiddenQueueRow(row.request)) return [];
  const mutations: ChatMutation[] = [];
  const saved = tab.messages.find((m) => m.id === messageId);
  if (
    !saved &&
    row.request.automationName !== undefined &&
    isDaemonQueuedAgentRow(attempt, scope)
  )
    mutations.push(
      automationStartNotice(
        chatId,
        messageId,
        row.request.automationName,
        row.enqueuedAtMs,
      ),
    );
  if (!saved)
    mutations.push({
      type: 'message.upserted',
      chatId,
      message: buildRestoredUserMessage(
        { ...row.request, ...sender },
        {
          timestamp: row.enqueuedAtMs,
          ...(attempt.voiceHandoff && { voiceHandoff: true as const }),
          ...(attempt.continuesAutomated && {
            continuesAutomated: true as const,
          }),
        },
      ),
    });
  else if (sender)
    mutations.push({
      type: 'message.upserted',
      chatId,
      message: { ...saved, ...sender },
    });
  if (action === 'launch') {
    const queuedMessageIds = runtime.queuedMessageIds.filter(
      (id) => id !== queueEntryId,
    );
    mutations.push({
      type: 'runtime.patched',
      chatId,
      runtime: {
        ...runtime,
        status:
          runtime.status === 'queued' && !queuedMessageIds.length
            ? 'idle'
            : runtime.status,
        queuedMessageIds,
        queuedMessages: runtime.queuedMessages?.filter(
          ({ id }) => id !== queueEntryId,
        ),
      },
    });
  }
  return mutations;
}

export function underOwnWorktreeId<T extends ScopeKey>(request: T): T {
  const own = {
    ...request,
    worktreeId: worktreeIdForStorageKey(request.projectId, request.worktreeId),
  };
  return own.worktreeId !== request.worktreeId && sameChatStorage(own, request)
    ? own
    : request;
}

export function rowUnderOwnIdMutations(
  current: ChatState,
  chatId: string,
  queueEntryId: string | undefined,
): ChatMutation[] {
  const runtime = current.runtimeByChatId[chatId];
  const row = runtime?.queuedMessages?.find(({ id }) => id === queueEntryId);
  if (!runtime || !row) return [];
  const request = underOwnWorktreeId(row.request);
  if (request === row.request) return [];
  return [
    {
      type: 'runtime.patched',
      chatId,
      runtime: {
        ...runtime,
        queuedMessages: runtime.queuedMessages?.map((each) =>
          each === row ? { ...row, request } : each,
        ),
      },
    },
  ];
}

type StoredRuntime = ChatState['runtimeByChatId'][string];

export function withoutUnstartedTurn(
  runtime: StoredRuntime,
  removed: readonly DaemonChatQueuedRow[],
  mayRun = false,
): StoredRuntime {
  const { activeTurn, ...rest } = runtime;
  return activeTurn !== undefined &&
    !mayRun &&
    runtime.turn?.current === undefined &&
    ['queued', 'idle', 'cancelled'].includes(runtime.status) &&
    removed.some(
      ({ request }) => request.userMessageId === activeTurn.userMessageId,
    )
    ? rest
    : runtime;
}

export function returnedQueueRowMutations(
  current: ChatState,
  {
    chatId,
    messageId,
    queueEntryId,
  }: {
    readonly chatId: string;
    readonly messageId: string;
    readonly queueEntryId?: string;
  },
  taken: DaemonChatQueuedRow | undefined,
  ownId = false,
): ChatMutation[] | undefined {
  const runtime = current.runtimeByChatId[chatId];
  const found =
    runtime?.queuedMessages?.find(({ id }) => id === queueEntryId) ?? taken;
  const tab = current.tabsFile.tabs.find(
    ({ id, kind }) => id === chatId && kind !== 'file',
  );
  if (!runtime || !found || !tab) return undefined;
  const prompt = tab.messages.find(({ id }) => id === messageId);
  const row = {
    ...found,
    request: {
      ...(ownId ? underOwnWorktreeId(found.request) : found.request),
      ...(prompt?.remoteInput === true && { remoteInput: true as const }),
      ...(prompt?.inputMode === 'voice' && { inputMode: 'voice' as const }),
    },
  };
  delete row.dispatching;
  const listed = runtime.queuedMessageIds.includes(row.id);
  const rows = runtime.queuedMessages ?? [];
  const next = {
    ...runtime,
    status: runtime.status === 'idle' ? ('queued' as const) : runtime.status,
    queuedMessageIds: listed
      ? runtime.queuedMessageIds
      : [row.id, ...runtime.queuedMessageIds],
    queuedMessages:
      listed && rows.includes(found)
        ? rows.map((each) => (each.id === row.id ? row : each))
        : [row, ...rows.filter(({ id }) => id !== row.id)],
  };
  if (next.activeTurn?.userMessageId === messageId) delete next.activeTurn;
  return [{ type: 'runtime.patched', chatId, runtime: next }];
}

function recordUnacceptedTurnEndMutation(
  tab: PersistedTab,
  userMessageId: string,
  outcome: 'cancelled' | 'failed',
  endedAt: number,
): ChatMutation {
  return {
    type: 'tab.metadata_patched',
    tabId: tab.id,
    patch: {
      ...(tab.trackedPlanImplementation?.userMessageId === userMessageId
        ? {
            turnEnds: withTurnEnd(
              tab.turnEnds,
              userMessageId,
              outcome,
              endedAt,
              tab.lastAcceptedUserMessageId,
            ),
          }
        : {}),
      unacceptedTurnEnds: {
        ...tab.unacceptedTurnEnds,
        [userMessageId]: outcome,
      },
    },
  };
}

export const INPUT_UNAVAILABLE_TO_QUEUE =
  'The input is no longer available to queue';

function restoredInputMutation(
  tab: ChatState['tabsFile']['tabs'][number] | undefined,
  chatId: string,
  mutation: Extract<ChatQueuePersistenceMutation, { type: 'restore-input' }>,
  view: ChatTurnLaunchAttemptsView | undefined,
): ChatMutation {
  const ledger = tab?.kind === 'file' ? undefined : tab?.inputDelivery;
  const row = isInputLedger(ledger)
    ? ledger.rows.find(({ id }) => id === mutation.rowId)
    : undefined;
  if (
    !isInputLedger(ledger) ||
    !row ||
    ledger.epoch !== mutation.epoch ||
    mutation.steerAttemptId !== undefined ||
    (mutation.intent !== undefined && isSteerRestoreIntent(mutation.intent)) ||
    mutation.continuation !== undefined ||
    (row.queueIntent !== undefined &&
      isSteerRestoreIntent(row.queueIntent.commandId)) ||
    row.ordinaryContinuation !== undefined ||
    (mutation.rowRevision !== undefined &&
      row.revision !== mutation.rowRevision) ||
    row.dismissedAt !== undefined ||
    (row.state !== 'cancelled' &&
      row.state !== 'editing' &&
      !(mutation.allowUncertain === true && row.state === 'uncertain')) ||
    (mutation.intent !== undefined &&
      row.queueIntent?.commandId !== mutation.intent)
  ) {
    throw new Error(INPUT_UNAVAILABLE_TO_QUEUE);
  }
  const refusal =
    row.currentAttemptId !== undefined ||
    view?.forMessage(chatId, row.id) !== undefined
      ? requeueRefusal(row, chatId, view)
      : undefined;
  if (refusal)
    throw new RequeueRefusedError(INPUT_UNAVAILABLE_TO_QUEUE, refusal);
  return {
    type: 'tab.metadata_patched',
    tabId: chatId,
    patch: {
      inputDelivery: {
        ...ledger,
        rows: ledger.rows.map((candidate) => {
          if (candidate !== row) return candidate;
          const {
            draft: _draft,
            queueIntent: _queueIntent,
            ordinaryContinuation: _ordinaryContinuation,
            currentAttemptId: _currentAttemptId,
            reason: _reason,
            editToken: _editToken,
            ...kept
          } = candidate;
          void _draft;
          void _queueIntent;
          void _ordinaryContinuation;
          void _currentAttemptId;
          void _reason;
          void _editToken;
          return {
            ...kept,
            state: 'queued',
            revision: candidate.revision + 1,
            text: mutation.request.text,
            payload: mutation.request,
            ...(mutation.ordinaryOnly === true ? { ordinaryOnly: true } : {}),
          };
        }),
      },
    },
  };
}

const queueChatKey = (target: ChatQueueTarget): string =>
  JSON.stringify([target.projectId, target.worktreeId, target.chatId]);

type SkippedRows = Map<string, ReadonlySet<string>>;
const skippedQueueRows = new WeakMap<ChatQueueService, SkippedRows>();
const skippedRowReports = new WeakMap<
  ChatQueueService,
  (chatId: string, rowId: string) => void
>();

function insertInSavedOrder(
  row: PersistedHostQueuedMessage,
  saved: readonly string[],
  rows: PersistedHostQueuedMessage[],
  ids: string[],
): void {
  const behind = idsAfter(row.id, saved);
  const before = rows.findIndex(({ id }) => behind.has(id));
  rows.splice(before < 0 ? rows.length : before, 0, row);
  insertIdInSavedOrder(row.id, behind, ids);
}

function idsAfter(id: string, saved: readonly string[]): Set<string> {
  const place = saved.indexOf(id);
  return new Set(place < 0 ? [] : saved.slice(place + 1));
}

function insertIdInSavedOrder(
  id: string,
  behind: ReadonlySet<string>,
  ids: string[],
): void {
  const index = ids.findIndex((candidate) => behind.has(candidate));
  ids.splice(index < 0 ? ids.length : index, 0, id);
}

export function reconcileDaemonHostQueue(
  repository: ChatStateV2Repository,
  skippedByChat: SkippedRows,
  now: () => number,
  holdsHostDelivery?: ChatQueueDependencies['holdsHostDelivery'],
  loadedRowIds: Set<string> = new Set(),
  authenticationPauseOf: ChatQueueService['authenticationPauseOf'] = (
    _target,
    saved,
  ) => saved,
  onMainRowChanged?: (target: ChatQueueTarget, attemptRef: string) => void,
  offersServed?: boolean,
  editsKeepAnyAttempt?: boolean,
): (
  target: ChatQueueTarget,
  queuedMessageIds: readonly string[],
  turnActive: boolean,
  mutation?: ChatQueuePersistenceMutation,
  queuedMessages?: readonly PersistedHostQueuedMessage[],
  activeTurnUserMessageId?: string,
  inFlight?: PersistedHostQueuedMessage,
  write?: ChatQueuePersistenceWrite,
) => Promise<void> {
  return async (
    target,
    queuedMessageIds,
    turnActive,
    mutation,
    queuedMessages,
    activeTurnUserMessageId,
    inFlight,
    write,
  ): Promise<void> => {
    const known = new Set(loadedRowIds);
    const skipped = skippedByChat.get(queueChatKey(target));
    const anchor =
      mutation?.type === 'edit' ||
      (mutation?.type === 'cancel' && mutation.revokedPhoneRowId)
        ? mutation.request.userMessageId
        : (inFlight?.request.userMessageId ?? activeTurnUserMessageId);
    for (const message of queuedMessages ?? [])
      if (holdsHostDelivery?.(message.request) === true)
        loadedRowIds.add(message.id);
    const scope: ScopeKey = {
      projectId: target.projectId,
      worktreeId: target.worktreeId,
    };
    const loaded = await repository.getState(scope, {
      chatIds: [target.chatId],
    });
    if (write) await write.after;
    if (
      !loaded.tabsFile.tabs.some(
        (candidate) =>
          candidate.id === target.chatId && candidate.kind !== 'file',
      )
    ) {
      if (mutation?.type === 'restore-input') {
        throw new Error(INPUT_UNAVAILABLE_TO_QUEUE);
      }
      await write?.preparePublish?.();
      write?.beforePublish?.();
      return;
    }
    const mainRowsChanged: string[] = [];
    let stoppedRestore = false;
    const commit = await repository.transactWith(
      scope,
      (current, _revision, transaction) => {
        const previous = current.runtimeByChatId[target.chatId] ?? {
          status: 'idle' as const,
          queuedMessageIds: [],
        };
        const tab = current.tabsFile.tabs.find(
          (candidate) => candidate.id === target.chatId,
        );
        const keepInFlight =
          inFlight !== undefined &&
          !queuedMessageIds.includes(inFlight.id) &&
          !tab?.messages.some(
            (message) => message.id === inFlight.request.userMessageId,
          ) &&
          !(
            mutation?.type === 'cancel' &&
            mutation.request.userMessageId === inFlight.request.userMessageId
          );
        const previousRows = previous.queuedMessages ?? [];
        const loadedRows = skipped
          ? previousRows.filter(({ id }) => !skipped.has(id))
          : previousRows;
        const previousDispatchingRow = loadedRows.find(
          (message) =>
            message.dispatching === true &&
            message.request.userMessageId ===
              previous.activeTurn?.userMessageId,
        );
        const takenByClaims = queueCopiesTakenByClaims(
          tab?.inputDelivery,
          mutation?.type === 'restore-input'
            ? { rowId: mutation.rowId, steerAttemptId: mutation.steerAttemptId }
            : undefined,
        );
        const nextQueuedMessageIds = queuedMessageIds.filter(
          (id) => !takenByClaims.has(id),
        );
        const nextQueuedMessages = (queuedMessages ?? []).filter(
          (message) => !takenByClaims.has(message.id),
        );
        if (keepInFlight && inFlight) {
          nextQueuedMessages.unshift({ ...inFlight, dispatching: true });
        }
        const representedUserMessageIds = new Set(
          nextQueuedMessages.map((message) => message.request.userMessageId),
        );
        if (
          turnActive &&
          activeTurnUserMessageId !== undefined &&
          previousDispatchingRow?.request.userMessageId ===
            activeTurnUserMessageId &&
          !representedUserMessageIds.has(
            previousDispatchingRow.request.userMessageId,
          ) &&
          !tab?.messages.some(
            (message) =>
              message.id === previousDispatchingRow.request.userMessageId,
          )
        ) {
          nextQueuedMessages.unshift(previousDispatchingRow);
          representedUserMessageIds.add(
            previousDispatchingRow.request.userMessageId,
          );
        }
        for (const message of loadedRows) {
          if (
            message.admitting !== true ||
            representedUserMessageIds.has(message.request.userMessageId) ||
            (mutation?.type === 'cancel' &&
              mutation.request.userMessageId ===
                message.request.userMessageId) ||
            tab?.messages.some(
              (row) => row.id === message.request.userMessageId,
            )
          ) {
            continue;
          }
          nextQueuedMessages.push(message);
          representedUserMessageIds.add(message.request.userMessageId);
        }
        const held: PersistedHostQueuedMessage[] = [];
        for (const message of loadedRows) {
          const id = message.request.userMessageId;
          if (
            holdsHostDelivery?.(message.request) !== true ||
            known.has(message.id) ||
            !previous.queuedMessageIds.includes(message.id) ||
            representedUserMessageIds.has(id) ||
            takenByClaims.has(message.id) ||
            (mutation !== undefined &&
              ('requests' in mutation
                ? mutation.requests.some((row) => row.userMessageId === id)
                : 'request' in mutation &&
                  mutation.request.userMessageId === id)) ||
            tab?.messages.some((row) => row.id === id)
          )
            continue;
          held.push(message);
          representedUserMessageIds.add(id);
        }
        nextQueuedMessages.unshift(...held);
        nextQueuedMessageIds.unshift(...held.map(({ id }) => id));
        const boundState = (
          message: PersistedHostQueuedMessage,
        ): string | undefined => {
          const record = transaction.turnLaunchAttempts?.forMessage(
            target.chatId,
            message.request.userMessageId,
          );
          return record?.queueEntryId === message.id &&
            !representedUserMessageIds.has(message.request.userMessageId) &&
            !(
              mutation?.type === 'cancel' &&
              mutation.request.userMessageId === message.request.userMessageId
            )
            ? record.state
            : undefined;
        };
        const steersBack = requeuedSteerIds(
          tab && tab.kind !== 'file' ? tab.inputDelivery : undefined,
        );
        for (const head of [false, true]) {
          const rows = loadedRows
            .filter((message) => {
              const state = boundState(message);
              return head
                ? state === 'parked' || state === 'claimed'
                : state === 'admitted';
            })
            .map((message) => {
              const row = { ...message };
              delete row.dispatching;
              return row;
            });
          const first = head
            ? rows
            : rows.filter(({ request }) =>
                steersBack.has(request.userMessageId),
              );
          nextQueuedMessages.unshift(...first);
          nextQueuedMessageIds.unshift(...first.map(({ id }) => id));
          if (head) continue;
          for (const row of rows) {
            if (steersBack.has(row.request.userMessageId)) continue;
            insertInSavedOrder(
              row,
              previous.queuedMessageIds,
              nextQueuedMessages,
              nextQueuedMessageIds,
            );
          }
        }
        const over = new Set(
          nextQueuedMessages.flatMap(({ id, request }) => {
            const record = transaction.turnLaunchAttempts?.forMessage(
              target.chatId,
              request.userMessageId,
            );
            return record?.queueEntryId === id &&
              (record.state === 'stopped' ||
                record.state === 'rejected' ||
                (record.state === 'ended' &&
                  record.claim?.consuming === true)) &&
              !(mutation?.type === 'restore-input' && mutation.rowId === id)
              ? [id]
              : [];
          }),
        );
        const keptMessages = nextQueuedMessages.filter(
          ({ id }) => !over.has(id),
        );
        const keptMessageIds = nextQueuedMessageIds.filter(
          (id) => !over.has(id),
        );
        const savedQueuedMessages: PersistedHostQueuedMessage[] =
          keptMessages.map((message) => {
            const { authenticationAttemptId: saved, ...row } = message;
            const pause = authenticationPauseOf(target, saved);
            return pause === undefined
              ? row
              : { ...row, authenticationAttemptId: pause };
          });
        if (skipped) {
          for (const row of previousRows) {
            if (!skipped.has(row.id)) continue;
            if (savedQueuedMessages.some(({ id }) => id === row.id))
              throw new Error(REASON_NOT_SAVED);
            if (previous.queuedMessageIds.includes(row.id))
              insertInSavedOrder(
                row,
                previous.queuedMessageIds,
                savedQueuedMessages,
                keptMessageIds,
              );
            else savedQueuedMessages.push(row);
          }
          const ledger = tab?.inputDelivery;
          for (const { id, state } of isInputLedger(ledger) ? ledger.rows : [])
            if (
              state === 'queued' &&
              skipped.has(id) &&
              previous.queuedMessageIds.includes(id) &&
              !keptMessageIds.includes(id)
            )
              insertIdInSavedOrder(
                id,
                idsAfter(id, previous.queuedMessageIds),
                keptMessageIds,
              );
        }
        const hasLiveStatus =
          LIVE_TURN_STATUSES.has(previous.status) ||
          previous.turn?.current !== undefined;
        stoppedRestore =
          previous.status === 'cancelled' &&
          write?.onStoppedRestore !== undefined;
        const preserveStop =
          stoppedRestore ||
          (previous.status === 'cancelled' &&
            (write?.editLease ||
              mutation?.type === 'edit' ||
              mutation?.type === 'cancel'));
        const status =
          hasLiveStatus || preserveStop
            ? previous.status
            : !turnActive && keptMessageIds.length > 0
              ? 'queued'
              : previous.status === 'queued' && keptMessageIds.length === 0
                ? 'idle'
                : previous.status;
        if (previous.status === 'cancelled' && status === 'queued')
          noteWaitingResumesStopped(
            transaction.turnLaunchAttempts,
            target.chatId,
            savedQueuedMessages,
          );
        const timestamp = now();
        const activeAttempt =
          !turnActive || activeTurnUserMessageId === undefined
            ? undefined
            : transaction.turnLaunchAttempts?.forMessage(
                target.chatId,
                activeTurnUserMessageId,
              );
        const activeTurnOver =
          activeAttempt?.state === 'ended' ||
          (activeAttempt?.workerEnd !== undefined &&
            activeAttempt.workerEnd.turnRunId ===
              activeAttempt.claim?.turnRunId);
        const startsAnother =
          previous.status === 'starting' &&
          previous.activeTurn !== undefined &&
          previous.activeTurn.userMessageId !== activeTurnUserMessageId &&
          ['claimed', 'accepted'].includes(
            transaction.turnLaunchAttempts?.forMessage(
              target.chatId,
              previous.activeTurn.userMessageId,
            )?.state ?? '',
          );
        const mutations: ChatMutation[] = [
          {
            type: 'runtime.patched',
            chatId: target.chatId,
            runtime: {
              ...(turnActive
                ? previous
                : withoutUnstartedTurn(
                    { ...previous, status },
                    previousRows.filter(
                      ({ id }) =>
                        !savedQueuedMessages.some((row) => row.id === id),
                    ),
                    previous.activeTurn !== undefined &&
                      ['claimed', 'accepted'].includes(
                        transaction.turnLaunchAttempts?.forMessage(
                          target.chatId,
                          previous.activeTurn.userMessageId,
                        )?.state ?? '',
                      ),
                  )),
              status,
              queuedMessageIds: keptMessageIds,
              queuedMessages: savedQueuedMessages,
              ...(turnActive && activeTurnUserMessageId && !activeTurnOver
                ? {
                    activeTurn:
                      startsAnother ||
                      previous.activeTurn?.userMessageId ===
                        activeTurnUserMessageId
                        ? previous.activeTurn
                        : {
                            userMessageId: activeTurnUserMessageId,
                            startedAt:
                              previous.activeTurn?.startedAt ?? timestamp,
                          },
                  }
                : {}),
              lastActivityAt: timestamp,
            },
          },
        ];
        if (mutation?.type === 'restore-input') {
          const attempts = transaction.turnLaunchAttempts;
          mutations.push(
            restoredInputMutation(tab, target.chatId, mutation, attempts),
          );
          mintRequeuedAttempt(
            attempts,
            target.chatId,
            mutation.rowId,
            mutation.rowId,
            offersServed ?? true,
          );
        }
        const restoredAsyncQuestionId =
          mutation?.type === 'edit' || mutation?.type === 'restore-input'
            ? mutation.restoredAsyncQuestionId
            : mutation?.type === 'cancel'
              ? mutation.request.asyncQuestionId
              : undefined;
        const restoredCard = current.tabsFile.pendingQuestions?.find(
          (question) =>
            question.requestId === restoredAsyncQuestionId &&
            question.chatId === target.chatId,
        );
        if (
          restoredAsyncQuestionId &&
          restoredCard &&
          mutation !== undefined &&
          'request' in mutation &&
          (Reflect.get(restoredCard, 'answerUserMessageId') === undefined ||
            asyncAnswerOwner(restoredCard) === mutation.request.userMessageId)
        ) {
          mutations.push(
            ...reopenAsyncQuestionMutations(
              current.tabsFile.pendingQuestions,
              target.chatId,
              restoredAsyncQuestionId,
            ),
          );
        }
        if (mutation?.type === 'edit') {
          if (mutation.custody) {
            const { owner, entryId } = mutation.custody;
            const view = transaction.turnLaunchAttempts;
            const record = view?.forMessage(
              target.chatId,
              mutation.request.userMessageId,
            );
            if (
              view &&
              record?.queueEntryId === entryId &&
              !isDaemonQueuedAgentRow(record, scope)
            ) {
              const editable =
                record.state === 'admitted' || record.state === 'parked';
              if (!editable && !editsKeepAnyAttempt)
                throw new Error(INPUT_UNAVAILABLE_TO_QUEUE);
              const { sentOwner, ...attempt } = record;
              const signIn =
                owner?.kind === 'personal' ? owner.signIn : undefined;
              if (
                editable &&
                sentOwner?.kind !== 'organization' &&
                owner?.kind === 'organization'
              )
                view.put({ ...attempt, sentOwner: owner });
              else if (
                sentOwner?.kind === 'personal' &&
                (sentOwner.signIn !== signIn || (editable && !owner))
              )
                view.put(attempt);
            }
          }
          const ledger = tab?.inputDelivery;
          if (
            isInputLedger(ledger) &&
            ledger.rows.some(
              (row) =>
                row.id === mutation.request.userMessageId &&
                row.payload.agentSenderProvenance &&
                row.state !== 'picked-up',
            )
          ) {
            mutations.push({
              type: 'tab.metadata_patched',
              tabId: target.chatId,
              patch: {
                inputDelivery: {
                  ...ledger,
                  rows: ledger.rows.map((row) =>
                    row.id === mutation.request.userMessageId &&
                    row.state !== 'picked-up'
                      ? {
                          ...row,
                          revision: row.revision + 1,
                          state: 'queued',
                          text: mutation.request.text,
                          payload: {
                            ...mutation.request,
                            agentSent: row.payload.agentSent,
                            agentSenderProvenance:
                              row.payload.agentSenderProvenance,
                            hiddenContext: row.payload.hiddenContext,
                          },
                        }
                      : row,
                  ),
                },
              },
            });
          }
          const existingMessage = tab?.messages.find(
            (message) => message.id === mutation.request.userMessageId,
          );
          if (existingMessage) {
            mutations.push({
              type: 'message.upserted',
              chatId: target.chatId,
              message: buildRestoredUserMessage(
                existingMessage.remoteInput === true
                  ? { ...mutation.request, remoteInput: true }
                  : mutation.request,
                existingMessage,
              ),
            });
          }
        } else if (mutation?.type === 'cancel') {
          const ledger = tab?.inputDelivery;
          const agentRow = isInputLedger(ledger)
            ? ledger.rows.find(
                (row) =>
                  row.id === mutation.request.userMessageId &&
                  row.payload.agentSenderProvenance !== undefined,
              )
            : undefined;
          if (
            (mutation.lastErrorMessage || agentRow) &&
            isInputLedger(ledger)
          ) {
            mutations.push({
              type: 'tab.metadata_patched',
              tabId: target.chatId,
              patch: {
                inputDelivery: {
                  ...ledger,
                  rows: ledger.rows.map((row) =>
                    row.id === mutation.request.userMessageId &&
                    row.state !== 'picked-up' &&
                    row.state !== 'cancelled'
                      ? {
                          ...row,
                          revision: row.revision + 1,
                          state: 'cancelled',
                          reason: mutation.agentSendRefusalCode
                            ? `agent_send:${mutation.agentSendRefusalCode}`
                            : (mutation.lastErrorMessage ?? 'cancelled'),
                          attempts: row.attempts.map((attempt) =>
                            attempt.pickedUpAt === undefined
                              ? {
                                  ...attempt,
                                  withdrawnAt: attempt.withdrawnAt ?? timestamp,
                                  turnOutcome: 'cancelled',
                                  turnSettledAt: timestamp,
                                }
                              : attempt,
                          ),
                        }
                      : row,
                  ),
                },
              },
            });
          }
          const stopped = transaction.turnLaunchAttempts?.forMessage(
            target.chatId,
            mutation.request.userMessageId,
          );
          const endedByStop =
            stopped?.state === 'stopped' && stopped.stopRequestId !== undefined;
          if (mutation.revokedPhoneRowId) {
            const messageId = mutation.request.userMessageId;
            const attempts = transaction.turnLaunchAttempts;
            const attempt = attempts?.forMessage(target.chatId, messageId);
            if (
              attempts &&
              attempt?.queueEntryId === mutation.revokedPhoneRowId &&
              (attempt.state === 'parked' || attempt.state === 'admitted')
            ) {
              attempts.put({
                ...attempt,
                state: 'stopped',
                reason: 'stopped_before_handoff',
              });
              mutations.push(
                ...queuedPromptMutations(current, scope, attempt, 'fail'),
              );
            }
          } else if (!mutation.keepPromptAsFailed && !endedByStop) {
            mutations.push({
              type: 'message.removed',
              chatId: target.chatId,
              messageId: mutation.request.userMessageId,
            });
          }
          if (tab && !endedByStop) {
            mutations.push(
              recordUnacceptedTurnEndMutation(
                tab,
                mutation.request.userMessageId,
                mutation.keepPromptAsFailed ? 'failed' : 'cancelled',
                timestamp,
              ),
            );
          }
        }
        const view = transaction.turnLaunchAttempts;
        const restated = (
          attempt: ChatTurnLaunchAttemptRecord,
        ): Pick<ChatTurnLaunchAttemptRecord, 'intent'> =>
          mutation?.type === 'edit' &&
          mutation.billing &&
          attempt.intent &&
          !isDaemonQueuedAgentRow(attempt, scope)
            ? { intent: { ...attempt.intent, billing: mutation.billing } }
            : {};
        const changed =
          (mutation?.type === 'edit' || mutation?.type === 'cancel') && view
            ? view.forMessage(target.chatId, mutation.request.userMessageId)
            : undefined;
        if (
          view &&
          changed &&
          (mutation?.type === 'edit' || mutation?.type === 'cancel') &&
          changed.state === 'admitted' &&
          !changed.claim &&
          changed.queuedBehindHost &&
          changed.queueEntryId !== undefined
        ) {
          if (mutation.type === 'cancel') {
            view.put({
              ...changed,
              state: 'stopped',
              reason: 'stopped_before_handoff',
              stopRequestId: `queue-cancel:${changed.attemptRef}`,
            });
          } else {
            const { releasedHere: _released, ...carried } =
              carriedAttemptFields(changed);
            void _released;
            view.replaceMainOffer(changed.attemptRef, {
              attemptRef: randomUUID(),
              admissionGeneration: view.nextGeneration(),
              chatId: changed.chatId,
              messageId: changed.messageId,
              eventNamespace: changed.eventNamespace,
              state: 'admitted',
              queueEntryId: changed.queueEntryId,
              queuedBehindHost: 'electron_main',
              ...carried,
              ...restated(changed),
            });
          }
          mainRowsChanged.push(changed.attemptRef);
        } else if (
          view &&
          mutation?.type === 'cancel' &&
          isWaitingAgentRow(changed, scope)
        ) {
          view.put({
            ...changed,
            state: 'stopped',
            reason: 'stopped_before_handoff',
            stopRequestId: `queue-cancel:${changed.attemptRef}`,
          });
        } else if (
          view &&
          changed &&
          mutation?.type === 'edit' &&
          changed.queueEntryId !== undefined &&
          (changed.state === 'admitted' ||
            changed.state === 'claimed' ||
            changed.state === 'parked')
        ) {
          const prompt = tab?.messages.find(
            ({ id }) => id === changed.messageId,
          );
          const row = current.runtimeByChatId[
            target.chatId
          ]?.queuedMessages?.find(({ id }) => id === changed.queueEntryId);
          if (prompt && row && (row.revision ?? 1) === 1)
            view.noteGivenBeforeEdit(changed, givenBy(prompt));
          view.put({
            ...changed,
            queueRowEdited: true,
            ...(changed.state !== 'claimed' && restated(changed)),
          });
        }
        return mutations;
      },
      {
        ...(mutation?.type !== 'end-setup-held' && mutation?.commandResult
          ? {
              source: 'renderer-command',
              mutationId: mutation.commandResult.commandId,
              commandResult: mutation.commandResult,
            }
          : { source: 'automation' }),
        chatIds: [target.chatId],
        ...(anchor && { messageAnchor: { messageId: anchor } }),
        ...(write ? { onQueued: write.onQueued } : {}),
        ...(write?.beforePublish ? { beforePublish: write.beforePublish } : {}),
        ...(write?.preparePublish
          ? { preparePublish: write.preparePublish }
          : {}),
      },
    );
    if (stoppedRestore) write?.onStoppedRestore?.();
    if (mutation?.type === 'restore-input' && !commit.applied) {
      throw new Error(INPUT_UNAVAILABLE_TO_QUEUE);
    }
    if (commit.applied)
      for (const attemptRef of mainRowsChanged)
        onMainRowChanged?.(target, attemptRef);
  };
}

export function queueRequestForChat(
  request: ChatSendMessageRequest,
  target: ChatQueueTarget,
): ChatSendMessageRequest | undefined {
  if (request.chatId !== target.chatId || !sameChatStorage(request, target))
    return undefined;
  return request.worktreeId === target.worktreeId
    ? request
    : { ...request, worktreeId: target.worktreeId };
}

function hydratePersistedQueueForChat(
  queue: ChatQueueService,
  state: ChatState,
  scope: ScopeKey,
  chatId: string,
): void {
  const target = { ...scope, chatId };
  const tab = state.tabsFile.tabs.find(
    (candidate) => candidate.id === chatId && candidate.kind !== 'file',
  );
  if (!tab) return;
  const runtime = state.runtimeByChatId[chatId];
  const durableOrder = runtime?.queuedMessageIds ?? [];
  const durableQueueIds = new Set(durableOrder);
  const inputLedger = isInputLedger(tab.inputDelivery)
    ? tab.inputDelivery
    : undefined;
  const takenByClaims = queueCopiesTakenByClaims(inputLedger);
  const queuedLedgerRowFor = (
    message: PersistedHostQueuedMessage,
  ): NonNullable<typeof inputLedger>['rows'][number] | undefined => {
    if (!inputLedger) return undefined;
    return (
      inputLedger.rows.find(
        (row) => row.id === message.id && row.state === 'queued',
      ) ??
      inputLedger.rows.find(
        (row) =>
          row.id === message.request.userMessageId && row.state === 'queued',
      )
    );
  };
  const persistedMessages = runtime?.queuedMessages ?? [];
  const loaded = loadedHostRowIds.get(queue);
  const orderIndex = new Map<string, number>();
  durableOrder.forEach((id, index) => orderIndex.set(id, index));
  const orderedMessages = [...persistedMessages].sort((left, right) => {
    const leftDispatch = left.dispatching === true ? 0 : 1;
    const rightDispatch = right.dispatching === true ? 0 : 1;
    if (leftDispatch !== rightDispatch) return leftDispatch - rightDispatch;
    const leftPos = orderIndex.get(left.id) ?? Number.MAX_SAFE_INTEGER;
    const rightPos = orderIndex.get(right.id) ?? Number.MAX_SAFE_INTEGER;
    return leftPos - rightPos;
  });
  const skipped = new Set<string>();
  for (const message of orderedMessages) {
    const request = queueRequestForChat(message.request, target);
    if (!request) {
      skipped.add(message.id);
      continue;
    }
    if (loaded?.holds(request) === true) loaded.ids.add(message.id);
    if (takenByClaims.has(message.id)) continue;
    const ledgerRow = queuedLedgerRowFor(message);
    const baseOptions = {
      ...(ledgerRow?.ordinaryOnly === true ? { ordinaryOnly: true } : {}),
      ...(tab.aiCreditsNoBillingSource ? { creditRefused: true } : {}),
      ...(message.revision !== undefined ? { revision: message.revision } : {}),
    };
    if (message.dispatching === true && !durableQueueIds.has(message.id)) {
      queue.hydratePersistedInput(
        request,
        message.id,
        message.origin,
        message.enqueuedAtMs,
        message.authenticationAttemptId,
        message.requiredAccountProxyConnectionId,
        { atHead: true, ...baseOptions },
      );
      continue;
    }
    if (!durableQueueIds.has(message.id)) continue;
    queue.hydratePersistedInput(
      request,
      message.id,
      message.origin,
      message.enqueuedAtMs,
      message.authenticationAttemptId,
      message.requiredAccountProxyConnectionId,
      {
        ...baseOptions,
        ahead: new Set(
          durableOrder.slice((orderIndex.get(message.id) ?? 0) + 1),
        ),
      },
    );
  }
  if (inputLedger) {
    for (const row of [...inputLedger.rows]
      .filter(
        (candidate) =>
          candidate.state === 'queued' && durableQueueIds.has(candidate.id),
      )
      .sort((left, right) => left.createdAt - right.createdAt)) {
      if (skipped.has(row.id)) continue;
      const request = queueRequestForChat(row.payload, target);
      if (!request) {
        if (!persistedMessages.some(({ id }) => id === row.id))
          skipped.add(row.id);
        continue;
      }
      queue.hydratePersistedInput(
        request,
        row.id,
        row.origin ?? 'desktop',
        row.createdAt,
        undefined,
        undefined,
        {
          ...(row.ordinaryOnly === true ? { ordinaryOnly: true } : {}),
          ...(tab.aiCreditsNoBillingSource ? { creditRefused: true } : {}),
        },
      );
    }
  }
  const byChat = skippedQueueRows.get(queue);
  const reported = byChat?.get(queueChatKey(target));
  if (skipped.size) byChat?.set(queueChatKey(target), skipped);
  else byChat?.delete(queueChatKey(target));
  for (const id of skipped)
    if (!reported?.has(id)) skippedRowReports.get(queue)?.(chatId, id);
}

function hasRowToHydrate(state: ChatState, chatId: string): boolean {
  const tab = state.tabsFile.tabs.find(
    (candidate) => candidate.id === chatId && candidate.kind !== 'file',
  );
  if (!tab) return false;
  const runtime = state.runtimeByChatId[chatId];
  const durable = new Set(runtime?.queuedMessageIds ?? []);
  const taken = queueCopiesTakenByClaims(
    isInputLedger(tab.inputDelivery) ? tab.inputDelivery : undefined,
  );
  return (runtime?.queuedMessages ?? []).some(
    ({ id, dispatching }) =>
      !taken.has(id) && (dispatching === true || durable.has(id)),
  );
}

async function chatsNotLoaded(
  repository: ChatStateV2Repository,
  queue: ChatQueueService,
  scope: ScopeKey,
): Promise<string[]> {
  const stored = { initializeIfMissing: false };
  const cutOff = await cutOffLaunchChatsOf(repository, scope);
  const listing = await repository.getState(scope, { chatIds: [] }, stored);
  const loaded = new Set(
    queue
      .getWorktreeSnapshots(scope.projectId, scope.worktreeId)
      .map(({ chatId }) => chatId),
  );
  const missing = new Set(cutOff.filter((chatId) => !loaded.has(chatId)));
  for (const [chatId, listed] of Object.entries(listing.runtimeByChatId)) {
    if ((listed?.queuedMessages?.length ?? 0) === 0) continue;
    if (loaded.has(chatId) || missing.has(chatId)) continue;
    const state = await repository.getState(
      scope,
      { chatIds: [chatId] },
      stored,
    );
    if (
      hasRowToHydrate(state, chatId) ||
      (
        await recoveredAdmittingRows(repository, scope, state, chatId, stored)
      ).some(({ remoteCommandId }) => remoteCommandId === undefined)
    )
      missing.add(chatId);
  }
  return [...missing];
}

export function daemonChatQueueWakeBlocker(
  ownership: ChatQueueOwnershipPort | undefined,
): (key: {
  readonly scope: ScopeKey;
  readonly chatId: string;
}) => { readonly turnId: string } | undefined {
  return ({ scope, chatId }) => {
    if (!ownership?.isBound()) return undefined;
    const verdict = evaluateTurnAdmission(
      ownership.getSnapshot({ ...scope, chatId }),
    );
    const wake =
      verdict.kind === 'blocked'
        ? verdict.blockers.find(
            (blocker) =>
              blocker.kind === 'receipt-foreground' ||
              blocker.kind === 'committed-foreground',
          )
        : undefined;
    return wake && 'turnId' in wake ? { turnId: wake.turnId } : undefined;
  };
}

export function daemonChatQueueHandBack(now: () => number = Date.now): (
  current: ChatState,
  record: {
    readonly chatId: string;
    readonly messageId: string;
    readonly pendingSystemInstructionIds?: readonly string[];
  },
  scope: ScopeKey,
) => { queueEntryId: string; mutations: ChatMutation[] } | undefined {
  return (
    current,
    { chatId, messageId, pendingSystemInstructionIds },
    scope,
  ) => {
    const tab = current.tabsFile.tabs.find(
      (candidate) => candidate.id === chatId && candidate.kind !== 'file',
    );
    const prompt = tab?.messages.find(({ id }) => id === messageId);
    const runtime = current.runtimeByChatId[chatId] ?? {
      status: 'idle' as const,
      queuedMessageIds: [],
    };
    const rows = runtime.queuedMessages ?? [];
    const kept = rows.find((row) => row.request.userMessageId === messageId);
    const text = prompt?.blocks.find((block) => block.type === 'text');
    if (!tab || (!kept && (!prompt || text?.type !== 'text'))) return undefined;
    const instructions = storedInstructions(tab, pendingSystemInstructionIds);
    const row: PersistedHostQueuedMessage = {
      ...(kept ?? {
        id: randomUUID(),
        request: {
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId,
          userMessageId: messageId,
          text: text?.type === 'text' ? text.text : '',
          ...(prompt?.remoteInput === true && { remoteInput: true as const }),
          ...(prompt?.writtenByPerson && { writtenByPerson: true as const }),
          ...(prompt?.inputMode && { inputMode: prompt.inputMode }),
          ...(prompt && messageHostAttachments(prompt)),
          ...(instructions.length > 0 && {
            pendingSystemInstructions: instructions,
          }),
          ...(prompt?.botModeOrigins !== undefined && {
            botModeOrigins: prompt.botModeOrigins,
          }),
          ...(prompt?.watcherFired && { watcherFired: prompt.watcherFired }),
          ...(prompt?.autoResume && { autoResume: prompt.autoResume }),
          ...(prompt?.agentSent && { agentSent: prompt.agentSent }),
          ...(text?.type === 'text' &&
            text.asyncQuestionAnswer?.startsTurn === true && {
              asyncQuestionId: text.asyncQuestionAnswer.requestId,
            }),
        },
        origin: 'desktop' as const,
        enqueuedAtMs: prompt?.timestamp ?? now(),
      }),
    };
    if (kept && prompt?.role === 'user')
      row.request = {
        ...kept.request,
        ...(prompt.remoteInput === true && { remoteInput: true as const }),
        ...(prompt.inputMode === 'voice' && { inputMode: 'voice' as const }),
      };
    delete row.dispatching;
    const inLine =
      kept !== undefined && runtime.queuedMessageIds.includes(row.id);
    const saved = (userMessageId: string): number =>
      tab.messages.findIndex(({ id }) => id === userMessageId);
    const own = saved(messageId);
    const others = rows.filter(({ id }) => id !== row.id);
    const place =
      others
        .map(({ request }) => {
          const at = saved(request.userMessageId);
          return at >= 0 && at < own;
        })
        .lastIndexOf(true) + 1;
    const earlier = new Set(others.slice(0, place).map(({ id }) => id));
    const ids = runtime.queuedMessageIds.filter((id) => id !== row.id);
    return {
      queueEntryId: row.id,
      mutations: [
        {
          type: 'runtime.patched',
          chatId,
          runtime: {
            ...runtime,
            ...(!kept &&
              runtime.status === 'cancelled' && { status: 'queued' as const }),
            queuedMessageIds: inLine
              ? runtime.queuedMessageIds
              : [
                  ...ids.filter((id) => earlier.has(id)),
                  row.id,
                  ...ids.filter((id) => !earlier.has(id)),
                ],
            queuedMessages: inLine
              ? rows.map((each) => (each.id === row.id ? row : each))
              : [...others.slice(0, place), row, ...others.slice(place)],
            lastActivityAt: now(),
          },
        },
      ],
    };
  };
}

const REFUSING_QUEUE_EXECUTION: DaemonChatQueueExecutionSeam = Object.freeze({
  dispatch: (): Promise<never> =>
    Promise.reject(
      executionUncomposedError(
        'Queued turn dispatch requires live execution, which is not composed on this daemon.',
      ),
    ),
  cancel: (): Promise<never> =>
    Promise.reject(
      executionUncomposedError(
        'Queued turn cancellation requires live execution, which is not composed on this daemon.',
      ),
    ),
  hasActiveProviderTurn: (): boolean => false,
});

async function recoveredAdmittingRows(
  repository: ChatStateV2Repository,
  scope: ScopeKey,
  state: ChatState,
  chatId: string,
  options?: { readonly initializeIfMissing?: boolean },
): Promise<PersistedHostQueuedMessage[]> {
  const tab = state.tabsFile.tabs.find(
    (candidate) => candidate.id === chatId && candidate.kind !== 'file',
  );
  const runtime = state.runtimeByChatId[chatId];
  if (!tab || !runtime?.queuedMessages) return [];
  const durableQueueIds = new Set(runtime.queuedMessageIds);
  const recovered: PersistedHostQueuedMessage[] = [];
  for (const message of runtime.queuedMessages) {
    if (message.admitting !== true || durableQueueIds.has(message.id)) continue;
    const request = queueRequestForChat(message.request, { ...scope, chatId });
    if (!request) continue;
    const { userMessageId } = request;
    if (
      isInputLedger(tab.inputDelivery) &&
      tab.inputDelivery.rows.some(
        (row) => row.payload.userMessageId === userMessageId,
      )
    )
      continue;
    if (
      runtime.queuedMessages.some(
        (queued) =>
          durableQueueIds.has(queued.id) &&
          queued.request.userMessageId === userMessageId,
      )
    )
      continue;
    if (await repository.hasMessage(scope, chatId, userMessageId, options))
      continue;
    recovered.push({ ...message, request });
  }
  return recovered;
}

async function recoverAdmittingQueueRowsForChat(
  repository: ChatStateV2Repository,
  queue: ChatQueueService,
  scope: ScopeKey,
  state: ChatState,
  chatId: string,
  mode: 'read' | 'write',
): Promise<void> {
  const tab = state.tabsFile.tabs.find(
    (candidate) => candidate.id === chatId && candidate.kind !== 'file',
  );
  if (!tab) return;
  const inputLedger = isInputLedger(tab.inputDelivery)
    ? tab.inputDelivery
    : undefined;
  const skipped = skippedQueueRows
    .get(queue)
    ?.get(queueChatKey({ ...scope, chatId }));
  const candidates = (
    await recoveredAdmittingRows(repository, scope, state, chatId)
  ).filter(({ id }) => !skipped?.has(id));
  if (candidates.length === 0) return;
  const endHydration = queue.beginInputHydration(
    scope.projectId,
    scope.worktreeId,
  );
  try {
    const current = (await repository.getState(scope, { chatIds: [chatId] }))
      .runtimeByChatId[chatId];
    for (const message of candidates) {
      if (
        !current?.queuedMessages?.some(
          (entry) => entry.id === message.id && entry.admitting === true,
        )
      )
        continue;
      const ordinaryOnly =
        inputLedger?.rows.some(
          (row) =>
            (row.id === message.id ||
              row.id === message.request.userMessageId) &&
            row.state === 'queued' &&
            row.ordinaryOnly === true,
        ) === true;
      await recoverAdmittingQueueRow(
        repository,
        queue,
        scope,
        chatId,
        message,
        {
          mode,
          ordinaryOnly,
          creditRefused: tab.aiCreditsNoBillingSource !== undefined,
        },
      );
    }
  } finally {
    endHydration();
  }
}

async function recoverAdmittingQueueRow(
  repository: ChatStateV2Repository,
  queue: ChatQueueService,
  scope: ScopeKey,
  chatId: string,
  message: PersistedHostQueuedMessage,
  options: {
    readonly mode: 'read' | 'write';
    readonly ordinaryOnly: boolean;
    readonly creditRefused: boolean;
  },
): Promise<void> {
  if (message.remoteCommandId !== undefined) {
    if (options.mode === 'write')
      await rejectRecoveredRemoteAdmission(
        repository,
        scope,
        chatId,
        message,
        message.remoteCommandId,
      );
    return;
  }
  const entryId = `admission-${message.request.userMessageId}`;
  if (!isValidId(entryId)) return;
  queue.hydratePersistedInput(
    message.request,
    entryId,
    message.origin,
    message.enqueuedAtMs,
    message.authenticationAttemptId,
    message.requiredAccountProxyConnectionId,
    {
      ...(options.ordinaryOnly ? { ordinaryOnly: true } : {}),
      ...(options.creditRefused ? { creditRefused: true } : {}),
      ...(message.revision !== undefined ? { revision: message.revision } : {}),
    },
  );
}

function onlyWaited(
  tab: PersistedTab,
  attempts: ChatTurnLaunchAttemptsView,
  { attemptRef, chatId, messageId }: ChatTurnLaunchAttemptRecord,
): boolean {
  return (
    tab.lastAcceptedUserMessageId !== messageId &&
    tab.turnEnds?.[messageId] === undefined &&
    tab.unacceptedTurnEnds?.[messageId] === undefined &&
    tab.interruptedTurns?.[messageId] === undefined &&
    attempts
      .toLedger()
      .records.every(
        (earlier) =>
          earlier.chatId !== chatId ||
          earlier.messageId !== messageId ||
          earlier.attemptRef === attemptRef ||
          earlier.state === 'parked' ||
          earlier.withdrawnBeforeConsume === true ||
          (earlier.state === 'stopped' && !earlier.claim),
      )
  );
}

export async function discardStoredScopeQueue(
  repository: ChatStateV2Repository,
  scope: ScopeKey,
  onWrite?: () => void,
  assertFencedStorage: () => void = () => undefined,
): Promise<void> {
  assertFencedStorage();
  await repository.getRevision(scope);
  if (repository.isAbsentScope(scope)) return;
  const listing = await repository.getState(scope, { pageOnly: true });
  assertFencedStorage();
  const unsettled = fencedChatsOf(repository, scope);
  const chatIds = [
    ...new Set([
      ...Object.entries(listing.runtimeByChatId).flatMap(([chatId, runtime]) =>
        hasQueuedRuntime(runtime) ? [chatId] : [],
      ),
      ...listing.tabsFile.tabs.flatMap((tab) =>
        hasQueuedInput(tab) ? [tab.id] : [],
      ),
    ]),
  ].filter((chatId) => !unsettled.has(chatId));
  if (chatIds.length === 0) return;
  const sentPrompts = new Set<string>();
  const promptKey = (chatId: string, userMessageId: string): string =>
    `${chatId}\0${userMessageId}`;
  for (const chatId of chatIds) {
    const answering = new Set<string>();
    for (const message of listing.runtimeByChatId[chatId]?.queuedMessages ?? [])
      if (message.request.asyncQuestionId)
        answering.add(message.request.userMessageId);
    const ledger = listing.tabsFile.tabs.find(
      ({ id }) => id === chatId,
    )?.inputDelivery;
    if (isInputLedger(ledger))
      for (const row of ledger.rows)
        if (row.state === 'queued' && row.payload.asyncQuestionId)
          answering.add(row.id);
    for (const userMessageId of answering)
      if (await repository.hasMessage(scope, chatId, userMessageId))
        sentPrompts.add(promptKey(chatId, userMessageId));
  }
  assertFencedStorage();
  await repository.transactWith(
    scope,
    (current, _revision, { turnLaunchAttempts: attempts }) => {
      const mutations: ChatMutation[] = chatIds.flatMap((chatId) => {
        const runtime = current.runtimeByChatId[chatId];
        const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
        const patched: ChatMutation[] = [];
        const cancelled: Record<string, 'cancelled'> = {};
        const neverRan = new Set<string>();
        for (const { id, request } of runtime?.queuedMessages ?? []) {
          const attempt = attempts?.forMessage(chatId, request.userMessageId);
          if (
            !attempts ||
            attempt?.queueEntryId !== id ||
            (attempt.state !== 'admitted' && attempt.state !== 'parked')
          )
            continue;
          attempts.put({
            ...attempt,
            state: 'stopped',
            reason: 'stopped_before_handoff',
          });
          if (tab && onlyWaited(tab, attempts, attempt))
            neverRan.add(request.userMessageId);
          if (
            isDaemonQueuedAgentRow(attempt, scope) ||
            tab?.messages.some((row) => row.id === request.userMessageId)
          )
            cancelled[request.userMessageId] = 'cancelled';
        }
        if (tab && Object.keys(cancelled).length > 0)
          patched.push({
            type: 'tab.metadata_patched' as const,
            tabId: chatId,
            patch: {
              unacceptedTurnEnds: { ...tab.unacceptedTurnEnds, ...cancelled },
            },
          });
        if (runtime && hasQueuedRuntime(runtime)) {
          const { queuedMessages: _discarded, ...rest } = runtime;
          void _discarded;
          patched.push({
            type: 'runtime.patched' as const,
            chatId,
            runtime: {
              ...rest,
              queuedMessageIds: [],
              status: rest.status === 'queued' ? 'idle' : rest.status,
            },
          });
        }
        const sent = new Set(tab?.messages.map(({ id }) => id));
        const unsent = (userMessageId: string): boolean =>
          !sent.has(userMessageId) &&
          !sentPrompts.has(promptKey(chatId, userMessageId));
        const answered = new Set<string>();
        for (const message of runtime?.queuedMessages ?? [])
          if (
            message.request.asyncQuestionId &&
            unsent(message.request.userMessageId)
          )
            answered.add(message.request.asyncQuestionId);
        if (tab && isInputLedger(tab.inputDelivery))
          for (const row of tab.inputDelivery.rows)
            if (
              row.state === 'queued' &&
              row.payload.asyncQuestionId &&
              unsent(row.id)
            )
              answered.add(row.payload.asyncQuestionId);
        for (const questionId of answered)
          patched.push(
            ...reopenAsyncQuestionMutations(
              current.tabsFile.pendingQuestions,
              chatId,
              questionId,
            ),
          );
        for (const { request } of runtime?.queuedMessages ?? [])
          if (
            request.asyncQuestionId !== undefined &&
            !answered.has(request.asyncQuestionId) &&
            neverRan.has(request.userMessageId)
          )
            patched.push(
              ...reopenOwnedAsyncAnswerMutations(
                current.tabsFile.pendingQuestions,
                chatId,
                request,
              ),
            );
        if (tab && hasQueuedInput(tab) && isInputLedger(tab.inputDelivery))
          patched.push({
            type: 'tab.metadata_patched' as const,
            tabId: chatId,
            patch: {
              inputDelivery: {
                ...tab.inputDelivery,
                rows: tab.inputDelivery.rows.map((row) =>
                  row.state === 'queued'
                    ? {
                        ...row,
                        revision: row.revision + 1,
                        state: 'cancelled' as const,
                      }
                    : row,
                ),
              },
            },
          });
        return patched;
      });
      return mutations.length > 0
        ? mutations
        : chatIds.slice(0, 1).map((tabId) => ({
            type: 'tab.metadata_patched' as const,
            tabId,
            patch: {},
          }));
    },
    {
      source: 'automation',
      mutationId: `scope-queue-discard:${randomUUID()}`,
      chatIds,
      allowDuringScopeDeletion: true,
      beforePublish: (): void => {
        assertFencedStorage();
        onWrite?.();
      },
    },
  );
}

export async function scopeHoldsStoredQueue(
  repository: ChatStateV2Repository,
  scope: ScopeKey,
): Promise<boolean> {
  await repository.getRevision(scope);
  if (repository.isAbsentScope(scope)) return false;
  const { runtimeByChatId, tabsFile } = await repository.getState(scope, {
    pageOnly: true,
  });
  return (
    Object.values(runtimeByChatId).some(hasQueuedRuntime) ||
    tabsFile.tabs.some(hasQueuedInput)
  );
}

function hasQueuedRuntime(
  runtime:
    | {
        readonly queuedMessages?: readonly unknown[];
        readonly queuedMessageIds: readonly string[];
      }
    | undefined,
): boolean {
  return (
    (runtime?.queuedMessages?.length ?? 0) > 0 ||
    (runtime?.queuedMessageIds.length ?? 0) > 0
  );
}

function hasQueuedInput(tab: { readonly inputDelivery?: unknown }): boolean {
  return (
    isInputLedger(tab.inputDelivery) &&
    tab.inputDelivery.rows.some(({ state }) => state === 'queued')
  );
}

async function rejectRecoveredRemoteAdmission(
  repository: ChatStateV2Repository,
  scope: ScopeKey,
  chatId: string,
  message: PersistedHostQueuedMessage,
  commandId: string,
): Promise<void> {
  const { userMessageId, asyncQuestionId } = message.request;
  await repository.transactWith(
    scope,
    (current) => {
      const runtime = current.runtimeByChatId[chatId];
      const remaining = runtime?.queuedMessages?.filter(
        (entry) =>
          entry.admitting !== true ||
          entry.request.userMessageId !== userMessageId,
      );
      const mutations: ChatMutation[] = [];
      if (
        runtime?.queuedMessages &&
        remaining &&
        remaining.length !== runtime.queuedMessages.length
      ) {
        const { queuedMessages: _dropped, ...rest } = runtime;
        void _dropped;
        mutations.push({
          type: 'runtime.patched',
          chatId,
          runtime:
            remaining.length > 0
              ? { ...rest, queuedMessages: remaining }
              : rest,
        });
      } else {
        mutations.push({
          type: 'tab.metadata_patched',
          tabId: chatId,
          patch: {},
        });
      }
      const { pendingQuestions } = current.tabsFile;
      const ownsAnswer = pendingQuestions?.some(
        (question) =>
          question.requestId === asyncQuestionId &&
          'answerUserMessageId' in question &&
          question.answerUserMessageId === userMessageId,
      );
      if (asyncQuestionId !== undefined && ownsAnswer === true)
        mutations.push(
          ...reopenAsyncQuestionMutations(
            pendingQuestions,
            chatId,
            asyncQuestionId,
          ),
        );
      return mutations;
    },
    {
      source: 'renderer-command',
      mutationId: `${chatId}:${commandId}:recovered-remote-rejected`,
      commandResult: {
        commandId,
        outcome: 'rejected',
        entityId: chatId,
        messageId: userMessageId,
        reason: CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE,
      },
      chatIds: [chatId],
    },
  );
}

async function rejectLeftoverRemoteAdmissions(
  repository: ChatStateV2Repository,
  scope: ScopeKey,
): Promise<number> {
  let rejected = 0;
  const listing = await repository.getState(scope, { pageOnly: true });
  for (const [chatId, listed] of Object.entries(listing.runtimeByChatId)) {
    if (
      !listed?.queuedMessages?.some(
        (message) =>
          message.admitting === true && message.remoteCommandId !== undefined,
      )
    )
      continue;
    const state = await repository.getState(scope, { chatIds: [chatId] });
    for (const message of await recoveredAdmittingRows(
      repository,
      scope,
      state,
      chatId,
    )) {
      if (message.remoteCommandId === undefined) continue;
      await rejectRecoveredRemoteAdmission(
        repository,
        scope,
        chatId,
        message,
        message.remoteCommandId,
      );
      rejected += 1;
    }
  }
  return rejected;
}

interface ScopeLoadFences {
  isFenced(scope: ScopeKey): boolean;
  runAdmitted<T>(scope: ScopeKey, run: () => Promise<T>): Promise<T>;
}

export type ClearStaleRetries = (scope: ScopeKey) => Promise<boolean>;

export function createStaleRetryClearing(options: {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly getFences: () => ScopeLoadFences | undefined;
  readonly clear: (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
  ) => Promise<boolean>;
  readonly onError?: (error: unknown, context: string) => void;
}): ClearStaleRetries {
  const passes = new Map<string, Promise<boolean | null>>();
  const clear = async (scope: ScopeKey): Promise<boolean | null> => {
    const repository = options.getRepository();
    const fences = options.getFences();
    if (!repository || fences?.isFenced(scope)) return null;
    try {
      if (await repository.scopeStorageMissing(scope)) return null;
      const run = (): Promise<boolean> => options.clear(repository, scope);
      return await (fences ? fences.runAdmitted(scope, run) : run());
    } catch (error) {
      options.onError?.(error, 'chat scope load stale retry state');
      return null;
    }
  };
  return async (scope) => {
    const key = JSON.stringify([scope.projectId, scope.worktreeId]);
    const pass = passes.get(key) ?? clear(scope);
    passes.set(key, pass);
    const cleared = await pass;
    if (cleared === null && passes.get(key) === pass) passes.delete(key);
    return cleared === true;
  };
}

export function withScopeLoadAdmissionRejection(
  module: RuntimeModule,
  options: {
    readonly ownership: readonly StorageOwnershipRow[];
    readonly getRepository: () => ChatStateV2Repository | undefined;
    readonly getFences: () => ScopeLoadFences | undefined;
    readonly onError?: (error: unknown, context: string) => void;
    readonly clearStaleRetries?: ClearStaleRetries;
  },
): RuntimeModule {
  const read = module.handlers.queries['core.chat.snapshot.get'];
  if (!read) return module;
  const loaded = new Map<
    string,
    { readonly pass: Promise<number | null>; settled: boolean }
  >();
  const load = async (scope: ScopeKey): Promise<number | null> => {
    const repository = options.getRepository();
    const fences = options.getFences();
    if (!repository || fences?.isFenced(scope)) return null;
    try {
      if (await repository.scopeStorageMissing(scope)) return null;
      const run = async (): Promise<number> => {
        const rejected = await rejectLeftoverRemoteAdmissions(
          repository,
          scope,
        );
        const cleared = await options.clearStaleRetries?.(scope);
        return rejected + (cleared ? 1 : 0);
      };
      return await (fences ? fences.runAdmitted(scope, run) : run());
    } catch (error) {
      options.onError?.(error, 'chat scope load admission rejection');
      return null;
    }
  };
  const snapshot = async (
    params: unknown,
    context: CanopyHandlerContext,
  ): Promise<unknown> => {
    const wire = (
      params as { scope: { workspaceId: string; worktreeId: string } }
    ).scope;
    const scope = { projectId: wire.workspaceId, worktreeId: wire.worktreeId };
    const key = JSON.stringify([scope.projectId, scope.worktreeId]);
    const settledBefore = loaded.get(key)?.settled === true;
    const first = await read(params, context);
    if (
      !CHAT_QUEUE_WRITE_NAMESPACES.every(
        (namespace) =>
          evaluateStorageWrite(namespace, 'daemon', options.ownership).allowed,
      )
    )
      return first;
    let entry = loaded.get(key);
    if (!entry) {
      const created = { pass: load(scope), settled: false };
      void created.pass.then(
        () => {
          created.settled = true;
        },
        () => {
          created.settled = true;
        },
      );
      entry = created;
      loaded.set(key, entry);
    }
    const changed = await entry.pass;
    if (changed === null) {
      if (loaded.get(key) === entry) loaded.delete(key);
      return first;
    }
    return !settledBefore && changed > 0 ? read(params, context) : first;
  };
  return {
    ...module,
    handlers: {
      ...module.handlers,
      queries: {
        ...module.handlers.queries,
        'core.chat.snapshot.get': snapshot,
      },
    },
  };
}

export function isBillingExpectationRefusal(error: unknown): boolean {
  if (
    !(error instanceof CanopyOperationError) ||
    error.payload.code !== 'core.chat.turn.launch.refused'
  )
    return false;
  const reason: unknown = Reflect.get(Object(error.payload.details), 'reason');
  return (
    reason === 'billing_choice_changed' || reason === 'billing_choice_missing'
  );
}

export function createDaemonChatQueueService(
  options: DaemonChatQueueServiceOptions,
): DaemonChatQueueHandle {
  const now = options.now ?? Date.now;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const execution = options.execution ?? REFUSING_QUEUE_EXECUTION;
  const loadedRowIds = new Set<string>();
  const skippedByChat: SkippedRows = new Map();
  const service: ChatQueueService = new ChatQueueService({
    ...(options.memoryHold && { memoryHold: options.memoryHold }),
    ...(execution.ownerAtEdit && { ownerAtEdit: execution.ownerAtEdit }),
    ...(execution.onSenderHold && { onSenderHold: execution.onSenderHold }),
    ...(execution.onNoDispatch && { onNoDispatch: execution.onNoDispatch }),
    ...(execution.onDequeue && { onDequeue: execution.onDequeue }),
    ...(execution.onDrain && { onDrain: execution.onDrain }),
    dispatch: (...args): ReturnType<DaemonChatQueueExecutionSeam['dispatch']> =>
      execution.dispatch(...args),
    cancel: (...args): ReturnType<DaemonChatQueueExecutionSeam['cancel']> =>
      execution.cancel(...args),
    settleCancelledTurn: (): void => undefined,
    hasActiveProviderTurn: (
      ...args
    ): ReturnType<DaemonChatQueueExecutionSeam['hasActiveProviderTurn']> =>
      execution.hasActiveProviderTurn(...args),
    isBackgroundServiceNotRunning: (error): boolean =>
      execution.waitsForMain?.(error) === true,
    ...(options.isLiveRemoteRow && {
      isLiveRemoteRow: options.isLiveRemoteRow,
    }),
    ...(options.onStoppedRestore && {
      onStoppedRestore: options.onStoppedRestore,
    }),
    ...(options.onExternalRetryParked && {
      onExternalRetryParked: (_request: unknown, rowId: string): void =>
        options.onExternalRetryParked?.(rowId),
    }),
    hasPendingProviderContinuation: (): boolean => false,
    isChatSessionLost: (error): boolean =>
      execution.isChatSessionLost?.(error) === true,
    isModelGatewayRefusal: isBillingExpectationRefusal,
    isPayerRefusal: isBillingExpectationRefusal,
    ...(options.hasNativeBackgroundWork && {
      hasNativeBackgroundWork: options.hasNativeBackgroundWork,
      isTurnHeldForBackgroundWorkError: (error: unknown): boolean =>
        execution.isTurnHeldForBackgroundWork?.(error) === true,
      decideTurnSessionReuse: () => Promise.resolve({ kind: 'reuse' as const }),
      holdsForBackgroundWork: (): boolean => false,
    }),
    isAutomationRunInput,
    pressReleasesCreditHold: true,
    holdsHostDelivery: options.holdsHostDelivery,
    holdQueuedReply: options.holdQueuedReply,
    ...(options.drainHoldMs && { drainHoldMs: options.drainHoldMs }),
    offersServed: options.offersServed === true,
    ...(options.isRefusedRow && { isRefusedRow: options.isRefusedRow }),
    ...(options.selectAfterSenderHold && {
      selectAfterSenderHold: options.selectAfterSenderHold,
    }),
    ...(options.releaseWatcherAuthority && {
      releaseWatcherAuthority: options.releaseWatcherAuthority,
    }),
    ...(options.ownership && { ownership: options.ownership }),
    isChatScopeDeletingError: (error): boolean =>
      (error instanceof CanopyOperationError &&
        error.payload.code === 'core.chat.scope.deleting') ||
      isDaemonChatSplitLockedError(error),
    isDelegationDeliveryActive:
      options.isDelegationDeliveryActive ?? ((): boolean => false),
    ...(options.execution &&
      options.ownership && {
        authorization: new ChatDispatchAuthorizationRegistry(options.ownership),
      }),
    ...(options.steer && {
      steerQueued: options.steer,
      getActiveProviderPluginSelections: createEmptyPluginSelections,
      normalizePluginSelections: desktopSharedPluginSelectionsNormalizer,
      pluginSelectionsEqual,
    }),
    persistRuntime: reconcileDaemonHostQueue(
      options.repository,
      skippedByChat,
      now,
      options.holdsHostDelivery,
      loadedRowIds,
      (target, saved) => service.savedAuthenticationPauseOf(target, saved),
      options.onMainRowChanged,
      options.offersServed,
      execution.editsKeepAnyAttempt,
    ),
    hasCommittedMessage: (target, userMessageId): Promise<boolean> =>
      options.repository.hasMessage(
        { projectId: target.projectId, worktreeId: target.worktreeId },
        target.chatId,
        userMessageId,
      ),
    broadcast: (): void => options.onRowsChanged?.(),
    onRowsChanged: (): void => options.onRowsChanged?.(),
    createId: randomUUID,
    now,
    schedule: (callback, delayMs): ReturnType<typeof setTimeout> => {
      const handle = setTimeout(() => {
        timers.delete(handle);
        callback();
      }, delayMs);
      handle.unref?.();
      timers.add(handle);
      return handle;
    },
    ...(options.onError && {
      logWarn: (message: string, ...args: unknown[]): void => {
        options.onError?.(args[0] ?? new Error(message), message);
      },
    }),
  });
  skippedQueueRows.set(service, skippedByChat);
  skippedRowReports.set(service, (chatId, rowId) =>
    options.onError?.(
      new Error('A waiting message names another project or folder.'),
      `chat-host:queue-row-not-loaded:${chatId}:${rowId}`,
    ),
  );
  service.holdDrainsForStartup();
  if (execution.returnInterrupted)
    queueRecovery.set(service, execution.returnInterrupted);
  if (options.holdsHostDelivery)
    loadedHostRowIds.set(service, {
      ids: loadedRowIds,
      holds: options.holdsHostDelivery,
    });
  return {
    service,
    dispose: () => {
      for (const handle of timers) clearTimeout(handle);
      timers.clear();
      service.dispose();
    },
  };
}

export class QueueRecoveryError extends Error {
  declare public readonly cause?: unknown;

  public constructor(readonly failures: ReadonlyMap<string, unknown>) {
    super('Some chat queues could not be recovered.');
    Object.defineProperty(this, 'cause', {
      value: failures.values().next().value,
      writable: true,
      configurable: true,
    });
  }
}
const queueRecovery = new WeakMap<
  ChatQueueService,
  (scope: ScopeKey, chatId?: string) => Promise<void>
>();

const loadedHostRowIds = new WeakMap<
  ChatQueueService,
  {
    ids: Set<string>;
    holds: NonNullable<ChatQueueDependencies['holdsHostDelivery']>;
  }
>();
const hostDeliveryTails = new WeakMap<
  ChatQueueService,
  Map<string, Promise<void>>
>();

export function withHostDeliveryChat<T>(
  service: ChatQueueService,
  repository: ChatStateV2Repository,
  target: ChatQueueTarget,
  run: (state: ChatState) => Promise<T> | T,
): Promise<T> {
  let tails = hostDeliveryTails.get(service);
  if (!tails)
    hostDeliveryTails.set(service, (tails = new Map<string, Promise<void>>()));
  const key = queueChatKey(target);
  const scope = { projectId: target.projectId, worktreeId: target.worktreeId };
  const work = async (): Promise<T> => {
    const end = service.beginInputHydration(scope.projectId, scope.worktreeId);
    try {
      await queueRecovery.get(service)?.(scope, target.chatId);
      const state = await repository.getState(scope, {
        chatIds: [target.chatId],
        hydratingQueue: true,
        queuedInputOriginsFor: target.chatId,
      });
      hydratePersistedQueueForChat(service, state, scope, target.chatId);
      await recoverAdmittingQueueRowsForChat(
        repository,
        service,
        scope,
        state,
        target.chatId,
        'write',
      );
      return await run(state);
    } finally {
      end();
    }
  };
  const result = (tails.get(key) ?? Promise.resolve()).then(work);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  tails.set(key, tail);
  void tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return result;
}

export async function loadChatQueue(
  service: ChatQueueService,
  repository: ChatStateV2Repository,
  target: ChatQueueTarget,
): Promise<void> {
  const scope = { projectId: target.projectId, worktreeId: target.worktreeId };
  const end = service.beginInputHydration(scope.projectId, scope.worktreeId);
  try {
    await queueRecovery.get(service)?.(scope, target.chatId);
    const state = await repository.getState(
      scope,
      {
        chatIds: [target.chatId],
        hydratingQueue: true,
        queuedInputOriginsFor: target.chatId,
      },
      { initializeIfMissing: false },
    );
    if (!state.runtimeByChatId[target.chatId]?.queuedMessages?.length) return;
    hydratePersistedQueueForChat(service, state, scope, target.chatId);
    await recoverAdmittingQueueRowsForChat(
      repository,
      service,
      scope,
      state,
      target.chatId,
      'write',
    );
  } finally {
    end();
  }
}

async function savedHostDelivery(
  repository: ChatStateV2Repository,
  request: ChatSendMessageRequest,
): Promise<
  'no-chat' | 'delivered' | 'taken' | 'queued' | 'changed' | 'absent'
> {
  const scope = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
  };
  const { chatId, userMessageId: id } = request;
  const state = await repository.getState(scope, { chatIds: [chatId] });
  const tab = state.tabsFile.tabs.find(
    (candidate) => candidate.id === chatId && candidate.kind !== 'file',
  );
  if (!tab) return 'no-chat';
  if (await repository.hasMessage(scope, chatId, id)) return 'delivered';
  const ledger = isInputLedger(tab.inputDelivery)
    ? tab.inputDelivery
    : undefined;
  if (
    tab.unacceptedTurnEnds?.[id] !== undefined ||
    ledger?.rows.some((row) => row.id === id && row.state !== 'queued')
  )
    return 'taken';
  const saved = state.runtimeByChatId[chatId]?.queuedMessages?.find(
    (message) => message.request.userMessageId === id,
  );
  if (!saved) return 'absent';
  const live = queueRequestForChat(saved.request, request);
  return live && sameDelivery(live, request) ? 'queued' : 'changed';
}

export function submitHostDelivery(
  service: ChatQueueService,
  repository: ChatStateV2Repository,
  request: ChatSendMessageRequest,
  options: ChatQueueSubmitOptions = {},
): Promise<'queued' | 'delivered'> {
  return submitResolvedHostDelivery(
    service,
    repository,
    underOwnWorktreeId(request),
    options,
  );
}

function submitResolvedHostDelivery(
  service: ChatQueueService,
  repository: ChatStateV2Repository,
  request: ChatSendMessageRequest,
  options: ChatQueueSubmitOptions,
): Promise<'queued' | 'delivered'> {
  const id = request.managedDelegationDeliveryId;
  if (!id || id !== request.userMessageId)
    return Promise.reject(new Error('Invalid delegation delivery'));
  if (options.startNowOnly) return Promise.reject(new ChatTurnBusyError());
  return withHostDeliveryChat(service, repository, request, async () => {
    assertChatPairingAuthorized(options.canCommit);
    const before = await savedHostDelivery(repository, request);
    if (before === 'no-chat') throw new Error('Chat not found');
    if (before === 'delivered') return 'delivered';
    if (before === 'taken')
      throw new Error('This host-only delivery was already taken');
    await service.submit(request, 'desktop', undefined, options);
    const after = await savedHostDelivery(repository, request);
    if (after === 'delivered') return 'delivered';
    if (after === 'queued' || after === 'taken') return 'queued';
    throw new Error('This host-only delivery was not saved');
  });
}

export const isHostDelivery = (request: ChatSendMessageRequest): boolean =>
  !!request.managedDelegationDeliveryId &&
  request.managedDelegationDeliveryId === request.userMessageId;

export async function enqueueHostMessage(
  service: ChatQueueService,
  repository: ChatStateV2Repository,
  caller: ChatSendMessageRequest,
  options: {
    readonly steer: boolean;
    readonly live: () => boolean;
    readonly waits?: boolean;
    readonly steerQueued?: ChatQueueDependencies['steerQueued'];
  },
): Promise<'steered' | 'queued' | 'refused'> {
  const request = underOwnWorktreeId(caller);
  const deliveryId = request.managedDelegationDeliveryId;
  if (!deliveryId || !isHostDelivery(request) || !options.live())
    throw new Error('Invalid delegation delivery');
  const { steerQueued } = options;
  const steered =
    options.steer &&
    steerQueued !== undefined &&
    (await withHostDeliveryChat(service, repository, request, async () => {
      let claimed = false;
      const first = (): boolean =>
        options.live() &&
        (claimed || service.hasNothingAhead(request, deliveryId));
      if (!first()) return false;
      const taken = await steerQueued(
        request,
        () => [],
        {
          commandId: `delegation-upward:${deliveryId}`,
          outcome: 'applied',
          entityId: request.chatId,
          queueRequestFingerprint: `delegation-upward:${deliveryId}`,
        },
        () => (claimed = true),
        'desktop',
        'restore',
        { row: first },
        deliveryId,
        null,
      ).catch(() => false);
      if (
        taken &&
        !(await steeredDeliveryKept(repository, request, deliveryId))
      )
        throw new Error('The running turn did not keep the delivery');
      return taken;
    }));
  if (steered) return 'steered';
  if (options.waits === false) {
    if ((await savedHostDelivery(repository, request)) === 'absent')
      return 'refused';
    throw new Error('The running turn did not confirm the delivery');
  }
  if (!service.hasForegroundOwner(request))
    throw new Error('The parent chat has no running turn to queue behind');
  const outcome = await submitResolvedHostDelivery(
    service,
    repository,
    request,
    {
      canCommit: () => options.live() && service.hasForegroundOwner(request),
    },
  );
  return outcome === 'delivered' ? 'steered' : 'queued';
}

export async function steeredDeliveryKept(
  repository: ChatStateV2Repository,
  target: ChatQueueTarget,
  id: string,
): Promise<boolean> {
  const state = await repository.getState(target, { chatIds: [target.chatId] });
  const ledger = state.tabsFile.tabs.find(
    (tab) => tab.id === target.chatId,
  )?.inputDelivery;
  const row = isInputLedger(ledger)
    ? ledger.rows.find((candidate) => candidate.id === id)
    : undefined;
  return row?.state === 'pending' || row?.state === 'picked-up';
}

export function cancelHostMessages(
  service: ChatQueueService,
  repository: ChatStateV2Repository,
  caller: ChatQueueTarget,
  pending: readonly string[],
): Promise<void> {
  const target = underOwnWorktreeId(caller);
  return withHostDeliveryChat(service, repository, target, () =>
    withdrawHostRows(service, target, pending),
  );
}

async function withdrawHostRows(
  service: ChatQueueService,
  target: ChatQueueTarget,
  pending: readonly string[],
): Promise<void> {
  let ids = pending;
  for (let attempt = 0; ids.length; attempt += 1) {
    await service.cancelUserMessages(target, ids);
    const running = service.runningTurnUserMessageId(target);
    ids = ids.filter(
      (id) => id !== running && service.holdsUserMessage(target, id),
    );
    if (ids.length && attempt === 5)
      throw new Error('A delegation host message stayed queued');
    if (ids.length)
      await new Promise((resolve) => setTimeout(resolve, 20 << attempt));
  }
}

function assertCallerWaits({
  signal,
  metadata,
}: Pick<CanopyHandlerContext, 'signal' | 'metadata'>): void {
  signal.throwIfAborted();
  if (
    metadata.deadlineAt !== undefined &&
    Date.parse(metadata.deadlineAt) <= Date.now()
  )
    throw new Error('The sign-in pause call passed its deadline.');
}

export async function commitDaemonAuthenticationPause(
  queue: ChatQueueService,
  repository: ChatStateV2Repository,
  caller: ChatQueueTarget,
  change:
    | { readonly kind: 'pause' | 'release'; readonly attemptId: string }
    | { readonly kind: 'stop' },
  context: Pick<CanopyHandlerContext, 'signal' | 'metadata'>,
): Promise<string | null> {
  const target = underOwnWorktreeId(caller);
  const scope = {
    projectId: target.projectId,
    worktreeId: target.worktreeId,
  };
  const endHydration = queue.beginInputHydration(
    scope.projectId,
    scope.worktreeId,
  );
  const hasChat = (state: ChatState): boolean =>
    state.tabsFile.tabs.some(
      ({ id, kind }) => id === target.chatId && kind !== 'file',
    );
  try {
    await queueRecovery.get(queue)?.(scope, target.chatId);
    const state = await repository.getState(scope, {
      chatIds: [target.chatId],
      hydratingQueue: true,
      queuedInputOriginsFor: target.chatId,
    });
    if (!hasChat(state)) return null;
    hydratePersistedQueueForChat(queue, state, scope, target.chatId);
    await recoverAdmittingQueueRowsForChat(
      repository,
      queue,
      scope,
      state,
      target.chatId,
      'write',
    );
    assertCallerWaits(context);
    if (change.kind !== 'pause')
      return (
        (await queue.endAuthenticationPause(
          target,
          change.kind === 'release' ? change.attemptId : undefined,
        )) ?? null
      );
    try {
      await queue.pauseForAuthentication(target, change.attemptId);
    } catch (error) {
      queue.releaseAuthenticationPause(target, change.attemptId);
      throw error;
    }
    if (
      !hasChat(await repository.getState(scope, { chatIds: [target.chatId] }))
    ) {
      queue.forgetAuthenticationPause(target);
      return null;
    }
    return change.attemptId;
  } catch (error) {
    const typed = translateQueueStorageError(error);
    if (typed && typed.payload.retry.kind !== 'same_idempotency_key')
      throw typed;
    throw new CanopyOperationError(
      {
        kind: 'unavailable',
        message: 'The sign-in pause was not saved.',
        retry: { kind: 'same_request', delayMs: 1_000 },
      },
      error,
    );
  } finally {
    endHydration();
  }
}

interface CommandBinding {
  readonly fingerprint: string;
  holders: number;
  inFlight?: Promise<QueueResult>;
  settled?: QueueResult;
}

export function createDaemonChatQueueModule(
  options: DaemonChatQueueModuleOptions,
): RuntimeModule {
  const commandFingerprints =
    options.commandFingerprints ?? createDaemonChatCommandFingerprints();
  const bindings = new Map<string, CommandBinding>();
  const remoteHolds = createRemoteQueueHolds(options.getQueue);
  options.onMainLost?.(remoteHolds.mainLost);

  const requireDaemonWriter = (): void => {
    for (const namespace of CHAT_QUEUE_WRITE_NAMESPACES) {
      if (
        !evaluateStorageWrite(namespace, 'daemon', options.ownership).allowed
      ) {
        throw unavailable(
          'ownership',
          'The daemon does not write chat storage under the current ownership rows.',
          { namespace },
        );
      }
    }
  };

  const requireHost = (): {
    repository: ChatStateV2Repository;
    queue: ChatQueueService;
  } => {
    const repository = options.getRepository();
    const queue = options.getQueue();
    if (!repository || !queue) {
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The daemon chat queue host is not ready.',
        retry: { kind: 'never' },
      });
    }
    return { repository, queue };
  };

  const admitScope = (scope: ScopeKey): void => {
    try {
      validateChatScopeIds(scope.projectId, scope.worktreeId);
    } catch {
      throw invalid('Invalid chat scope identifier.');
    }
    assertScopeServed(scope);
  };

  const confine = async (
    scope: ScopeKey,
    { servedOnly = false }: { servedOnly?: boolean } = {},
  ): Promise<void> => {
    admitScope(scope);
    try {
      if (servedOnly)
        resolveDaemonChatTabsFilePath(scope.projectId, scope.worktreeId);
      else
        await assertDerivedChatStorageConfined(options.dataRoot, {
          workspaceId: scope.projectId,
          worktreeId: scope.worktreeId,
        });
    } catch (error) {
      throw (
        translateQueueStorageError(error) ??
        new CanopyOperationError(
          {
            kind: 'unavailable',
            message: 'Chat storage is temporarily unavailable.',
            retry: { kind: 'same_idempotency_key', delayMs: 1_000 },
          },
          error,
        )
      );
    }
  };

  const receiptResult = (
    commandId: string,
    revision: number,
    outcome: QueueResult['outcome'],
    details: Partial<Pick<QueueResult, 'reason' | 'entityId'>> = {},
  ): QueueResult => ({
    commandId,
    revision,
    outcome,
    ...details,
  });

  const validateQueueParams = (params: QueueParams): void => {
    readId(params.commandId, 'commandId');
    readId(params.chatId, 'chatId');
    readId(params.entryId, 'entryId');
    if ('mutation' in params) {
      if (
        params.mutation.kind === 'edit' &&
        params.mutation.text.length > MAX_TEXT_LENGTH
      ) {
        throw invalid('mutation.text must be a bounded string.');
      }
      if (
        params.mutation.kind === 'move' &&
        params.mutation.beforeEntryId !== null
      ) {
        readId(params.mutation.beforeEntryId, 'mutation.beforeEntryId');
      }
      if (
        params.mutation.kind === 'lock' &&
        params.mutation.acquisitionId !== undefined
      ) {
        readId(params.mutation.acquisitionId, 'mutation.acquisitionId');
      }
    }
  };

  const admit = (params: QueueParams, context: CanopyHandlerContext): void => {
    requireDaemonWriter();
    if (
      params._meta.idempotencyKey !== params.commandId ||
      (context.metadata.idempotencyKey !== undefined &&
        context.metadata.idempotencyKey !== params.commandId)
    ) {
      throw invalid('Chat command id must match the idempotency key.');
    }
  };

  const once = async (
    params: QueueParams,
    fingerprint: string,
    start: () => Promise<QueueResult>,
    revalidate?: (replayed: QueueResult) => Promise<QueueResult>,
  ): Promise<QueueResult> => {
    const key = JSON.stringify([
      params.scope.workspaceId,
      params.scope.worktreeId,
      params.commandId,
    ]);
    const sharedClaim = commandFingerprints.claim(key, fingerprint);
    let binding = bindings.get(key);
    if (binding && binding.fingerprint !== fingerprint) {
      sharedClaim.release();
      throw new CanopyOperationError({
        kind: 'conflict',
        message: REASON_KEY_REUSED,
        retry: { kind: 'never' },
      });
    }
    const replay = (outcome: QueueResult): QueueResult =>
      outcome.outcome === 'applied'
        ? { ...outcome, outcome: 'already_applied' }
        : outcome;
    if (binding?.settled) {
      sharedClaim.settle();
      const replayed = replay(binding.settled);
      return revalidate ? revalidate(replayed) : replayed;
    }
    if (binding?.inFlight) {
      try {
        const replayed = replay(await binding.inFlight);
        if (replayed.outcome === 'conflict') sharedClaim.release();
        else sharedClaim.settle();
        return revalidate ? await revalidate(replayed) : replayed;
      } catch (error) {
        sharedClaim.release();
        throw error;
      }
    }
    bindings.delete(key);
    binding ??= { fingerprint, holders: 0 };
    binding.holders += 1;
    bindings.set(key, binding);
    for (const oldest of bindings.keys()) {
      if (bindings.size <= MAX_BOUND_COMMAND_KEYS) break;
      bindings.delete(oldest);
    }
    const held = binding;
    const release = (): void => {
      held.holders -= 1;
      if (held.holders === 0 && bindings.get(key) === held) {
        bindings.delete(key);
      }
    };
    const attempt = start();
    held.inFlight = attempt;
    try {
      const outcome = await attempt;
      if (outcome.outcome === 'conflict') {
        release();
        sharedClaim.release();
      } else {
        held.settled = outcome;
        sharedClaim.settle();
      }
      return outcome;
    } catch (error) {
      release();
      sharedClaim.release();
      throw error;
    } finally {
      if (held.inFlight === attempt) delete held.inFlight;
    }
  };

  const revalidateLockReplay =
    (params: UpdateParams, acquisitionId: string | undefined) =>
    async (replayed: QueueResult): Promise<QueueResult> => {
      if (replayed.outcome !== 'already_applied') return replayed;
      const scope = underOwnWorktreeId({
        projectId: params.scope.workspaceId,
        worktreeId: params.scope.worktreeId,
      });
      const { repository, queue } = requireHost();
      if (
        queue.holdsEditLock(
          { ...scope, chatId: params.chatId },
          params.entryId,
          acquisitionId,
        )
      ) {
        return replayed;
      }
      const revision = await repository
        .getRevision(scope)
        .catch(() => replayed.revision);
      return receiptResult(params.commandId, revision, 'rejected', {
        reason: REASON_LOCK_UNAVAILABLE,
      });
    };

  const mapQueueOutcome = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    commandId: string,
    chatId: string,
    queueResult: ChatQueueSteerResult,
    isMove: boolean,
  ): Promise<QueueResult> => {
    const revision = await repository.getRevision(scope);
    if (queueResult === 'conflict') {
      return receiptResult(commandId, revision, 'conflict', {
        reason: QUEUE_ENTRY_REVISION_CONFLICT_REASON,
      });
    }
    if (queueResult === 'requeued') {
      return receiptResult(commandId, revision, 'rejected', {
        reason: STEER_REQUEUED_REASON,
      });
    }
    if (queueResult === 'not_found') {
      return receiptResult(commandId, revision, 'not_found');
    }
    if (queueResult === 'busy') {
      return receiptResult(commandId, revision, 'rejected', {
        reason: isMove ? REASON_MOVE_BUSY : REASON_DISPATCH_BUSY,
      });
    }
    return receiptResult(commandId, revision, 'applied', { entityId: chatId });
  };

  const execute = async (
    params: QueueParams,
    fingerprint: string,
    executionOptions: {
      readonly durableReceiptExpected: boolean;
      readonly checkExpectedRevision: boolean;
    },
    runMutation: (
      repository: ChatStateV2Repository,
      queue: ChatQueueService,
      scope: ScopeKey,
      guard: ChatQueueEntryGuard | undefined,
    ) => Promise<QueueResult>,
  ): Promise<QueueResult> => {
    const caller = {
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
    };
    await confine(caller);
    const scope = underOwnWorktreeId(caller);
    const { repository, queue } = requireHost();
    try {
      const receipt = await repository.getReceipt(scope, params.commandId);
      if (receipt && receipt.queueRequestFingerprint !== fingerprint) {
        return receiptResult(
          params.commandId,
          await repository.getRevision(scope),
          'conflict',
          { reason: REASON_KEY_REUSED },
        );
      }
      if (
        executionOptions.durableReceiptExpected &&
        receipt &&
        receipt.retryAttempt === undefined
      ) {
        const reason = portableReason(receipt.outcome, receipt.reason);
        return receiptResult(
          params.commandId,
          receipt.revision,
          receipt.outcome === 'applied' ? 'already_applied' : receipt.outcome,
          {
            ...(reason !== undefined && { reason }),
            ...(receipt.entityId !== undefined && {
              entityId: receipt.entityId,
            }),
          },
        );
      }
      await queueRecovery.get(queue)?.(scope, params.chatId);
      if (
        executionOptions.checkExpectedRevision &&
        params.expectedRevision !== undefined
      ) {
        await repository.assertExpectedRevision(scope, params.expectedRevision);
      }
      const endHydration = queue.beginInputHydration(
        scope.projectId,
        scope.worktreeId,
      );
      try {
        const state = await repository.getState(scope, {
          chatIds: [params.chatId],
          hydratingQueue: true,
          queuedInputOriginsFor: params.chatId,
        });
        hydratePersistedQueueForChat(queue, state, scope, params.chatId);
        await recoverAdmittingQueueRowsForChat(
          repository,
          queue,
          scope,
          state,
          params.chatId,
          'write',
        );
        const guard: ChatQueueEntryGuard | undefined =
          params.entryRevision === undefined
            ? undefined
            : { entryRevision: params.entryRevision };
        return await runMutation(repository, queue, scope, guard);
      } finally {
        endHydration();
      }
    } catch (error) {
      if (error instanceof ChatStateRevisionConflictError) {
        const revision = await repository.getRevision(scope).catch(() => 0);
        return receiptResult(params.commandId, revision, 'conflict', {
          reason: REASON_CHAT_CHANGED,
        });
      }
      const typed = translateQueueStorageError(error);
      if (typed) throw typed;
      const revision = await repository.getRevision(scope).catch(() => 0);
      return receiptResult(params.commandId, revision, 'rejected', {
        reason: REASON_NOT_SAVED,
      });
    }
  };

  const readSnapshot = async (
    params: SnapshotParams,
    context: CanopyHandlerContext,
  ): Promise<SnapshotResult> => {
    requireDaemonWriter();
    if (params.entry && params.runningTurnsOnly)
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'An entry read reads queued rows, not running turns.',
        retry: { kind: 'never' },
      });
    const caller = {
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
    };
    await confine(caller, { servedOnly: params.runningTurnsOnly === true });
    const scope = underOwnWorktreeId(caller);
    const repository = options.getRepository();
    const queue = options.getQueue();
    if (!repository || !queue) {
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: CORE_CHAT_QUEUE_SNAPSHOT_UNAVAILABLE,
        message: 'The daemon chat queue host is not ready.',
        retry: { kind: 'same_request', delayMs: 1_000 },
      });
    }
    if (params.runningTurnsOnly) {
      if (classifyChatScopeProject(scope.projectId) === 'bot')
        try {
          await guardDaemonChatBotStorage(scope.projectId, []);
        } catch (error) {
          throw (
            translateQueueStorageError(error) ??
            new CanopyOperationError(
              {
                kind: 'unavailable',
                message: 'Chat storage is temporarily unavailable.',
                retry: { kind: 'same_request', delayMs: 1_000 },
              },
              error,
            )
          );
        }
      const listRunning = (
        automationRun: (chatId: string, userMessageId: string) => boolean,
      ): NonNullable<SnapshotResult['runningTurns']> => {
        const turns = queue
          .chatIdsWithEntries(scope.projectId, scope.worktreeId)
          .flatMap((chatId) => {
            const target = {
              projectId: scope.projectId,
              worktreeId: scope.worktreeId,
              chatId,
            };
            const userMessageId = queue.runningTurnUserMessageId(target);
            if (!userMessageId) return [];
            return queue.runningAutomationTurn(target) ||
              automationRun(chatId, userMessageId)
              ? [{ chatId, userMessageId, automation: true as const }]
              : [{ chatId, userMessageId }];
          });
        const listed = new Set(turns.map(({ chatId }) => chatId));
        for (const { chatId, userMessageId } of options.runningTurns?.(scope) ??
          [])
          if (!listed.has(chatId))
            turns.push({
              chatId,
              userMessageId,
              ...(automationRun(chatId, userMessageId) && {
                automation: true as const,
              }),
            });
        return turns;
      };
      let runningTurns = listRunning(() => false);
      if (runningTurns.length > 0)
        try {
          const attempts = new ChatTurnLaunchAttemptsView(
            await repository.getTurnLaunchAttempts(scope, {
              initializeIfMissing: false,
            }),
            0,
          );
          runningTurns = listRunning(
            (chatId, userMessageId) =>
              (
                attempts.forMessage(chatId, userMessageId) ??
                attempts.forRun(chatId, userMessageId)
              )?.automationRun === true,
          );
        } catch (error) {
          options.onError?.(error, 'chat-queue:running-turns');
          runningTurns = listRunning(() => true);
        }
      const backgroundWork = readDaemonChatCodexBackgroundWork(scope);
      const keptWork = params.keptWork
        ? (options.keptWork?.(scope) ?? []).map((chat) =>
            params.answering ? chat : { chatId: chat.chatId },
          )
        : [];
      return {
        snapshots: [],
        ...(runningTurns.length > 0 && { runningTurns }),
        ...((params.backgroundWork || backgroundWork.length > 0) && {
          backgroundWork,
        }),
        ...(keptWork.length > 0 && { keptWork }),
      };
    }
    const endHydration = queue.beginInputHydration(
      scope.projectId,
      scope.worktreeId,
    );
    let unread: readonly string[] = [...fencedChatsOf(repository, scope)];
    const hydrate = async (): Promise<void> => {
      const failed = new Map<string, unknown>();
      try {
        await queueRecovery.get(queue)?.(scope);
      } catch (error) {
        if (!(error instanceof QueueRecoveryError)) throw error;
        for (const [id, cause] of error.failures) {
          if (chatStorageRefusalIn(cause)) throw cause;
          failed.set(id, cause);
        }
      }
      const listing = await repository.getState(
        scope,
        { chatIds: [] },
        { initializeIfMissing: false },
      );
      for (const [chatId, listed] of Object.entries(listing.runtimeByChatId)) {
        if (failed.has(chatId)) continue;
        if ((listed?.queuedMessages?.length ?? 0) === 0) continue;
        try {
          const state = await repository.getState(scope, {
            chatIds: [chatId],
            hydratingQueue: true,
            queuedInputOriginsFor: chatId,
          });
          if (
            (state.runtimeByChatId[chatId]?.queuedMessages?.length ?? 0) === 0
          )
            continue;
          const target = { ...scope, chatId };
          const notLoaded = (
            state.runtimeByChatId[chatId]?.queuedMessages ?? []
          ).filter(({ id }) => queue.rowRevision(target, id) === undefined);
          hydratePersistedQueueForChat(queue, state, scope, chatId);
          await recoverAdmittingQueueRowsForChat(
            repository,
            queue,
            scope,
            state,
            chatId,
            'read',
          );
          if (
            notLoaded.some(
              ({ id }) => queue.rowRevision(target, id) !== undefined,
            )
          )
            queue.wakeQueuedMessages(target);
        } catch (error) {
          if (chatStorageRefusalIn(error)) throw error;
          failed.set(chatId, error);
        }
      }
      if (params.entry && failed.has(params.entry.chatId))
        throw failed.get(params.entry.chatId);
      unread = [...failed.keys()];
    };
    try {
      if (!options.admitHydration) await hydrate();
      else if (!(await options.admitHydration(scope, hydrate)) && !params.entry)
        unread = [
          ...new Set([
            ...unread,
            ...(await chatsNotLoaded(repository, queue, scope)),
          ]),
        ];
    } catch (error) {
      const typed = translateQueueStorageError(error);
      if (typed) throw typed;
      throw new CanopyOperationError(
        {
          kind: 'unavailable',
          message: 'Chat storage is temporarily unavailable.',
          retry: { kind: 'same_request', delayMs: 1_000 },
        },
        error,
      );
    } finally {
      endHydration();
    }
    const writer = context.caller.grants.includes('core.chat.write');
    const shown = (): ReturnType<ChatQueueService['getWorktreeSnapshots']> =>
      queue
        .getWorktreeSnapshots(scope.projectId, scope.worktreeId)
        .filter(({ chatId }) => !unread.includes(chatId));
    const limitedRows = await usageLimitRowIds(
      { ...scope, dataRoot: options.dataRoot },
      repository,
      shown(),
      (options.now ?? Date.now)(),
    ).catch((): ReadonlySet<string> => new Set());
    const projected = projectQueueSnapshots(
      shown().map((snapshot) => ({
        ...withUsageLimitReason(snapshot, limitedRows),
        worktreeId: caller.worktreeId,
      })),
      writer,
    );
    if (!params.entry)
      return unread.length > 0
        ? { ...projected, unreadChatIds: [...unread] }
        : projected;
    return entryTextChunk(
      projected,
      params.entry,
      writer
        ? await entryFilesForMain(repository, scope, params.entry)
        : undefined,
    );
  };

  const module = defineRuntimeModule({
    name: DAEMON_CHAT_QUEUE_MODULE,
    plane: 'core',
    definitions: {
      queries: {
        'core.chat.queue.snapshot.get':
          CORE_QUERY_DEFINITIONS['core.chat.queue.snapshot.get'],
      },
      instructions: {
        'core.chat.queue.entry.cancel':
          CORE_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.cancel'],
        'core.chat.queue.entry.force':
          CORE_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.force'],
        'core.chat.queue.entry.update':
          CORE_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.update'],
      },
      streams: {},
    },
    handlers: {
      queries: {
        'core.chat.queue.snapshot.get': readSnapshot,
      },
      instructions: {
        'core.chat.queue.entry.force': async (
          params,
          context,
        ): Promise<QueueResult> => {
          admit(params, context);
          validateQueueParams(params);
          const pressStands = options.getQueue()?.watchPress({
            ...underOwnWorktreeId({
              projectId: params.scope.workspaceId,
              worktreeId: params.scope.worktreeId,
            }),
            chatId: params.chatId,
          });
          if (params.releaseHold) assertHoldReleaseTrusted(params, context);
          const pressedChat = {
            ...underOwnWorktreeId({
              projectId: params.scope.workspaceId,
              worktreeId: params.scope.worktreeId,
            }),
            chatId: params.chatId,
          };
          const runningTurnId = (): string | undefined =>
            options.liveExecution?.runningTurnId?.(pressedChat);
          let pressedTurnId = runningTurnId();
          const remote = await openRemoteQueueAction(
            params.remoteActor,
            params.scope,
            context,
            options.remotePaired,
          );
          const fingerprint = queueRequestFingerprint(
            'core.chat.queue.entry.force',
            params,
          );
          return once(params, fingerprint, () =>
            execute(
              params,
              fingerprint,
              { durableReceiptExpected: true, checkExpectedRevision: true },
              async (repository, queue, scope, guard) => {
                const row = queue
                  .getWorktreeSnapshots(scope.projectId, scope.worktreeId)
                  .find(({ chatId }) => chatId === params.chatId)
                  ?.queue.find(({ id }) => id === params.entryId);
                if (!row)
                  return mapQueueOutcome(
                    repository,
                    scope,
                    params.commandId,
                    params.chatId,
                    'not_found',
                    false,
                  );
                if (guard && row.revision !== guard.entryRevision)
                  return mapQueueOutcome(
                    repository,
                    scope,
                    params.commandId,
                    params.chatId,
                    'conflict',
                    false,
                  );
                if (!options.liveExecution)
                  throw executionUncomposedError(
                    'Sending a queued message now requires live turn execution, which is not composed on this daemon.',
                  );
                await options.botGate?.assertAdmits(scope.projectId);
                const target = { ...scope, chatId: params.chatId };
                if (queue.heldRemoteRowIds(target).has(params.entryId)) {
                  if (!guard || remote || !params.releaseHold)
                    return mapQueueOutcome(
                      repository,
                      scope,
                      params.commandId,
                      params.chatId,
                      'busy',
                      false,
                    );
                  let released = false;
                  let changed = false;
                  let taken = false;
                  await repository.transactWith(
                    scope,
                    (state, _revision, transaction) => {
                      const saved = state.runtimeByChatId[
                        params.chatId
                      ]?.queuedMessages?.find(
                        ({ id }) => id === params.entryId,
                      );
                      if (
                        !saved ||
                        (saved.revision ?? 1) !== guard.entryRevision
                      ) {
                        changed = true;
                        return [];
                      }
                      const view = transaction.turnLaunchAttempts;
                      const waiting = view?.forMessage(
                        params.chatId,
                        saved.request.userMessageId,
                      );
                      if (
                        !view ||
                        !waiting ||
                        (waiting.remoteBridge === undefined &&
                          waiting.pairedSender === undefined)
                      )
                        return [];
                      const waits =
                        waiting.state === 'parked' ||
                        (waiting.state === 'admitted' && !waiting.claim);
                      if (
                        waiting.remoteBridge === undefined &&
                        waiting.queuedBehindHost === undefined &&
                        (waits ? options.offersServed !== true : !waiting.claim)
                      ) {
                        if (waits && waiting.queueEntryId === params.entryId)
                          view.put({ ...waiting, releasedHere: true });
                        return [];
                      }
                      if (waiting.queueEntryId !== params.entryId || !waits) {
                        taken = true;
                        return [];
                      }
                      view.put({
                        ...waiting,
                        releasedHere: true,
                        queuedBehindHost: 'electron_main',
                      });
                      released = true;
                      return [];
                    },
                    {
                      source: 'renderer-command',
                      mutationId: `queue-release:${params.commandId}`,
                      chatIds: [params.chatId],
                    },
                  );
                  if (changed)
                    return mapQueueOutcome(
                      repository,
                      scope,
                      params.commandId,
                      params.chatId,
                      'conflict',
                      false,
                    );
                  if (taken)
                    return mapQueueOutcome(
                      repository,
                      scope,
                      params.commandId,
                      params.chatId,
                      'busy',
                      false,
                    );
                  if (released) {
                    queue.releaseRemoteRow(target, params.entryId);
                    return receiptResult(
                      params.commandId,
                      await repository.getRevision(scope),
                      'rejected',
                      { reason: REASON_WAITS_FOR_MAIN },
                    );
                  }
                }
                const known = await options.liveExecution.ownershipKnown({
                  ...scope,
                  chatId: params.chatId,
                });
                let interrupting = false;
                const force = async (): ReturnType<typeof queue.force> => {
                  const held = remote
                    ? await remote.guard(
                        repository,
                        target,
                        params.entryId,
                        guard,
                      )
                    : guard;
                  const turnId = runningTurnId();
                  pressedTurnId ??= turnId;
                  if (turnId !== undefined && turnId !== pressedTurnId)
                    return 'busy';
                  return queue.force(
                    target,
                    params.entryId,
                    {
                      commandId: params.commandId,
                      outcome: 'applied',
                      entityId: params.chatId,
                      queueRequestFingerprint: fingerprint,
                    },
                    {
                      ...held,
                      ...(pressStands && { pressStands }),
                      ...(isWorkflowAssistantProject(scope.projectId) && {
                        prioritizeOnRestore: isWaitForMainRefusal,
                      }),
                      beforeInterrupt: () => {
                        interrupting = true;
                        if (context.caller.grants.includes('core.chat.write'))
                          options.liveExecution?.noteEndedByPerson?.(target);
                      },
                    },
                    remote?.canCommit,
                    params.releaseHold,
                  );
                };
                let outcome: Awaited<ReturnType<typeof queue.force>>;
                const press = (): ReturnType<typeof queue.force> =>
                  remote ? remote.run(force) : force();
                try {
                  outcome = known ? await press() : 'busy';
                  if (
                    interrupting &&
                    outcome === 'busy' &&
                    pressStands?.() !== false &&
                    waitingRowIds(queue, target).includes(params.entryId)
                  ) {
                    if (!queue.hasForegroundOwner(target))
                      outcome = await press();
                    if (outcome === 'busy' && pressStands?.() !== false)
                      await putFirst(
                        queue,
                        target,
                        params.entryId,
                        remote?.canCommit,
                      );
                  }
                } catch (error) {
                  if (isTurnNotEndedRefusal(error) && pressStands?.() !== false)
                    await putFirst(
                      queue,
                      target,
                      params.entryId,
                      remote?.canCommit,
                    );
                  if (!isWaitForMainRefusal(error)) throw error;
                  if (params.releaseHold)
                    queue.releaseRemoteRow(target, params.entryId);
                  if (isWorkflowAssistantProject(scope.projectId))
                    return mapQueueOutcome(
                      repository,
                      scope,
                      params.commandId,
                      params.chatId,
                      'applied',
                      false,
                    );
                  return receiptResult(
                    params.commandId,
                    await repository.getRevision(scope),
                    'rejected',
                    { reason: REASON_WAITS_FOR_MAIN },
                  );
                }
                return mapQueueOutcome(
                  repository,
                  scope,
                  params.commandId,
                  params.chatId,
                  outcome,
                  false,
                );
              },
            ),
          );
        },
        'core.chat.queue.entry.cancel': async (
          params,
          context,
        ): Promise<QueueResult> => {
          admit(params, context);
          validateQueueParams(params);
          const remote = await openRemoteQueueAction(
            params.remoteActor,
            params.scope,
            context,
            options.remotePaired,
          );
          const fingerprint = queueRequestFingerprint(
            'core.chat.queue.entry.cancel',
            params,
          );
          return once(params, fingerprint, () =>
            execute(
              params,
              fingerprint,
              { durableReceiptExpected: true, checkExpectedRevision: true },
              async (repository, queue, scope, guard) => {
                const durableCommandResult = {
                  commandId: params.commandId,
                  outcome: 'applied' as const,
                  entityId: params.chatId,
                  queueRequestFingerprint: fingerprint,
                };
                const cancel = (): ReturnType<typeof queue.cancel> =>
                  queue.cancel(
                    { ...scope, chatId: params.chatId },
                    params.entryId,
                    durableCommandResult,
                    guard,
                    remote?.canCommit,
                  );
                const outcome = await (remote ? remote.run(cancel) : cancel());
                return mapQueueOutcome(
                  repository,
                  scope,
                  params.commandId,
                  params.chatId,
                  outcome,
                  false,
                );
              },
            ),
          );
        },
        'core.chat.queue.entry.update': async (
          params,
          context,
        ): Promise<QueueResult> => {
          admit(params, context);
          if (params.mutation.kind === 'steer' && !options.liveExecution) {
            throw unavailable(
              'execution_uncomposed',
              'Queued message steering requires live turn execution, which is not composed on this daemon.',
              { mutation: 'steer' },
            );
          }
          if (
            params.mutation.kind === 'edit' &&
            params.mutation.acquisitionId !== undefined
          ) {
            throw unavailable(
              'unserved',
              'Held edits are not available on this core.',
              { unsupported: ['mutation.acquisitionId'] },
            );
          }
          if (
            params.mutation.kind === 'edit' &&
            params.mutation.attachments?.mode === 'replace' &&
            !context.caller.grants.includes(DAEMON_CHAT_AGENT_SEND_GRANT)
          )
            throw editFilesUntrusted();
          validateQueueParams(params);
          const { mutation, remoteActor } = params;
          if (
            remoteActor &&
            mutation.kind === 'edit' &&
            mutation.billing !== undefined
          )
            throw invalid(
              "Another computer's edit can't state what pays for a message.",
            );
          if (remoteActor?.sessionEnded) {
            assertRemoteQueueActorTrusted(context);
            if (
              mutation.kind !== 'lock' ||
              mutation.locked ||
              remoteActor.holdOwner === undefined
            )
              throw invalid('An ended session only releases its edit holds.');
            const { repository } = requireHost();
            await remoteHolds.ended(remoteActor.holdOwner);
            return receiptResult(
              params.commandId,
              await repository.getRevision({
                projectId: params.scope.workspaceId,
                worktreeId: params.scope.worktreeId,
              }),
              'applied',
              { entityId: params.chatId },
            );
          }
          const remote = await openRemoteQueueAction(
            remoteActor,
            params.scope,
            context,
            options.remotePaired,
          );
          const runQueue = <T>(action: () => Promise<T>): Promise<T> =>
            remote ? remote.run(action) : action();
          const remoteEdit = remote && {
            remoteInput: true as const,
            ...(remote.actor.senderLabel && {
              remoteSenderLabel: remote.actor.senderLabel,
            }),
          };
          const isLock = mutation.kind === 'lock';
          const fingerprint = queueRequestFingerprint(
            'core.chat.queue.entry.update',
            params,
          );
          return once(
            params,
            fingerprint,
            () =>
              execute(
                params,
                fingerprint,
                {
                  durableReceiptExpected: !isLock,
                  checkExpectedRevision: !isLock && mutation.kind !== 'steer',
                },
                async (repository, queue, scope, guard) => {
                  const durableCommandResult = {
                    commandId: params.commandId,
                    outcome: 'applied' as const,
                    entityId: params.chatId,
                    queueRequestFingerprint: fingerprint,
                  };
                  if (mutation.kind === 'steer') {
                    const target = { ...scope, chatId: params.chatId };
                    const outcome = await runQueue(async () =>
                      queue.steer(
                        target,
                        params.entryId,
                        durableCommandResult,
                        remote
                          ? await remote.guard(
                              repository,
                              target,
                              params.entryId,
                              guard,
                            )
                          : guard,
                        remote?.canCommit,
                      ),
                    );
                    return mapQueueOutcome(
                      repository,
                      scope,
                      params.commandId,
                      params.chatId,
                      outcome,
                      false,
                    );
                  }
                  if (mutation.kind === 'edit') {
                    const attachments = mutation.attachments;
                    const files =
                      attachments?.mode === 'replace'
                        ? hostAttachmentsOf(attachments)
                        : undefined;
                    if (!mutation.text.trim())
                      await assertEditLeavesFiles(
                        repository,
                        scope,
                        { chatId: params.chatId, entryId: params.entryId },
                        attachments === undefined ? 'kept' : files,
                      );
                    if (files)
                      await assertEditFiles(
                        repository,
                        options.fileRoots,
                        scope,
                        { chatId: params.chatId, entryId: params.entryId },
                        files,
                      );
                    const outcome = await runQueue(() =>
                      queue.edit(
                        {
                          ...scope,
                          chatId: params.chatId,
                          entryId: params.entryId,
                          text: mutation.text,
                          ...remoteEdit,
                          ...(mutation.inputMode
                            ? { inputMode: mutation.inputMode }
                            : {}),
                          ...(mutation.billing && {
                            billing: mutation.billing,
                          }),
                          ...(attachments?.mode === 'replace'
                            ? {
                                ...(attachments.fileReferences && {
                                  fileReferences: attachments.fileReferences,
                                }),
                                ...(attachments.attachmentPaths && {
                                  attachmentPaths: attachments.attachmentPaths,
                                }),
                                ...(attachments.attachmentPromptContexts && {
                                  attachmentPromptContexts:
                                    attachments.attachmentPromptContexts,
                                }),
                              }
                            : {}),
                        },
                        durableCommandResult,
                        attachments === undefined ? 'preserve' : 'replace',
                        guard,
                        remote?.canCommit,
                        remote?.actor.holdOwner,
                      ),
                    );
                    return mapQueueOutcome(
                      repository,
                      scope,
                      params.commandId,
                      params.chatId,
                      outcome,
                      false,
                    );
                  }
                  if (mutation.kind === 'move') {
                    const outcome = await runQueue(() =>
                      queue.move(
                        { ...scope, chatId: params.chatId },
                        params.entryId,
                        mutation.beforeEntryId,
                        durableCommandResult,
                        guard,
                        remote?.canCommit,
                      ),
                    );
                    return mapQueueOutcome(
                      repository,
                      scope,
                      params.commandId,
                      params.chatId,
                      outcome,
                      true,
                    );
                  }
                  let lockOutcome: Awaited<
                    ReturnType<typeof queue.setEditLock>
                  >;
                  const holdOwner = remote?.actor.holdOwner;
                  if (mutation.locked && holdOwner !== undefined)
                    remoteHolds.took(holdOwner);
                  try {
                    lockOutcome = await runQueue(() =>
                      queue.setEditLock(
                        { ...scope, chatId: params.chatId },
                        params.entryId,
                        mutation.locked,
                        mutation.acquisitionId,
                        guard,
                        remote?.canCommit,
                        holdOwner,
                      ),
                    );
                  } catch (error) {
                    const typed = translateQueueStorageError(error);
                    if (typed) throw typed;
                    const revision = await repository
                      .getRevision(scope)
                      .catch(() => 0);
                    return receiptResult(
                      params.commandId,
                      revision,
                      'rejected',
                      {
                        reason: portableLockErrorReason(error),
                      },
                    );
                  }
                  return mapQueueOutcome(
                    repository,
                    scope,
                    params.commandId,
                    params.chatId,
                    lockOutcome,
                    false,
                  );
                },
              ),
            mutation.kind === 'lock' && mutation.locked
              ? revalidateLockReplay(params, mutation.acquisitionId)
              : undefined,
          );
        },
      },
      streams: {},
    },
  });
  return options.admit ? options.admit(module) : module;
}
