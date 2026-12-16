import { createHash, randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { QUEUE_ENTRY_REVISION_CONFLICT_REASON } from '@canopy/core-runtime/node/chat/host/queue/receipt-reasons';
import {
  CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE,
  ChatDispatchAuthorizationRegistry,
} from '@canopy/core-runtime/node/chat/queue/chat-dispatch-authorization';
import {
  ChatScopePathEscapeError,
  validateChatScopeIds,
} from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import {
  ChatQueueService,
  isAutomationRunInput,
  type ChatQueueEntryGuard,
  type ChatQueueMutationResult,
  type ChatQueueOwnershipPort,
  type ChatQueuePersistenceMutation,
  type ChatQueuePersistenceWrite,
} from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import { evaluateTurnAdmission } from '@canopy/core-runtime/node/chat/queue/chat-turn-phase';
import { withTurnEnd } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-ends';
import {
  isInputLedger,
  queueCopiesTakenByClaims,
} from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import {
  ChatStateRepositoryLoadError,
  ChatStateRevisionConflictError,
} from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  IdentifierValidationError,
  isValidId,
  validateId,
} from '@canopy/core-runtime/node/identifiers';
import {
  evaluateStorageWrite,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_QUEUE_SNAPSHOT_UNAVAILABLE,
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  type CanopyInstructionParams,
  type CanopyInstructionResult,
  type CanopyQueryParams,
  type CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import {
  classifyChatScopeProject,
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import { readAutoResumeMetadata } from '@canopy/protocol/remote-control/shell';
import { chatAgentSent } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import {
  guardDaemonChatBotStorage,
  isChatScopeWriterLockError,
  resolveDaemonChatTabsFilePath,
} from './chat-host-ports';
import {
  assertDerivedChatStorageConfined,
  unservedScope,
  unwrapCauseChain,
} from './chat-host-reads';
import { DaemonRepositoryPortRefusalError } from './chat-repository-port';
import {
  DaemonWorkspacePathTransientError,
  DaemonWorkspaceScopeUnservedError,
} from './chat-workspace-port';
import {
  DaemonWorkspacePathConfinementError,
  DaemonWorkspaceS2ScopeUnservedError,
  DaemonWorkspaceWorktreeUnknownError,
} from './chat-workspace-port-s2';

/**
 * The daemon chat queue host and instruction module (CAN-9199 S29a):
 * composes a daemon-owned `ChatQueueService` over `ChatStateV2Repository` and
 * serves `core.chat.queue.entry.cancel` and `core.chat.queue.entry.update`
 * (`mutation.kind: 'edit' | 'move' | 'lock'`).
 *
 * - Ownership: every call checks `chat_storage_v2` and `chat_storage_manifests`
 *   against the compiled ownership rows before any I/O; while Electron main
 *   remains the writer, calls refuse `capability_unavailable` with
 *   `details.reason: 'ownership'`.
 * - Execution boundary: `ChatQueueService` runs with `holdDrainsForStartup()`
 *   until live provider execution composes (S29b/S31b). `mutation.kind === 'steer'`
 *   refuses `capability_unavailable` with `details.reason: 'execution_uncomposed'`.
 *   So does `core.chat.queue.entry.force` (CAN-9199 B2-A, Run now and Send
 *   now) for a row it finds: it answers a gone row `not_found` and a stale
 *   entry revision `conflict` as in process, and changes nothing before the
 *   refusal. A held remote row is released only by a Run now pressed in this
 *   computer's window (CAN-7947); the wire carries no release, so the daemon
 *   never releases one.
 * - `core.chat.queue.snapshot.get` (CAN-9199 B2-A) reads every queued row of
 *   a worktree scope without draining or dispatching. Host-local attachment
 *   paths, file references and prompt contexts reach only a caller holding
 *   `core.chat.write` (Electron main's proven-peer session); every other
 *   caller reads `hasAttachments: true` instead.
 * - Provenance & attachments: an edit without `mutation.attachments` passes
 *   `'preserve'` so existing host-side attachment paths, file references, and
 *   sender provenance remain intact. The desktop's own window edit carries its
 *   captured attachments as `replace` or `clear` over the proven desktop peer
 *   session (the only caller granted `core.chat.write`), and the edit then
 *   sets them exactly as the in-process queue command does.
 * - Keyed idempotency: scope-partitioned command keys bind `[operation, params]`
 *   (excluding `_meta`), rejecting cross-parameter or cross-operation reuse
 *   with `conflict`, replaying settled outcomes as `already_applied`, and
 *   honoring durable repository receipts across daemon restarts.
 */

/** The queue instructions this module registers, sorted. */
export const DAEMON_CHAT_QUEUE_OPERATIONS = [
  'core.chat.queue.entry.cancel',
  'core.chat.queue.entry.force',
  'core.chat.queue.entry.update',
] as const;

/** The queue queries this module registers (CAN-9199 B2-A). */
export const DAEMON_CHAT_QUEUE_QUERIES = [
  'core.chat.queue.snapshot.get',
] as const;

export const DAEMON_CHAT_QUEUE_MODULE = 'core.daemon.chat-queue';

/** The `core.chat.queue.entry.update` mutations served in S29a. */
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

const PORTABLE_REASONS: ReadonlySet<string> = new Set([
  REASON_CHAT_CHANGED,
  REASON_NOT_SAVED,
  REASON_KEY_REUSED,
  REASON_MOVE_BUSY,
  REASON_DISPATCH_BUSY,
  REASON_LOCK_UNAVAILABLE,
  REASON_LOCK_BUSY,
  QUEUE_ENTRY_REVISION_CONFLICT_REASON,
]);

/** Persisted live canonical turn statuses that queue reconciliation must preserve. */
const LIVE_TURN_STATUSES: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

const MAX_BOUND_COMMAND_KEYS = 4_096;

/** Bound on edited queued message text, matching desktop chat command validation. */
const MAX_TEXT_LENGTH = 512 * 1024;

type CancelParams = CanopyInstructionParams<'core.chat.queue.entry.cancel'>;
type UpdateParams = CanopyInstructionParams<'core.chat.queue.entry.update'>;
type ForceParams = CanopyInstructionParams<'core.chat.queue.entry.force'>;
type QueueParams = CancelParams | UpdateParams | ForceParams;
type SnapshotParams = CanopyQueryParams<'core.chat.queue.snapshot.get'>;
type SnapshotResult = CanopyQueryResult<'core.chat.queue.snapshot.get'>;

/** Queued-row fields that carry host-local paths, kept from non-writers. */
const HOST_ATTACHMENT_FIELDS = [
  'attachmentPaths',
  'fileReferences',
  'attachmentPromptContexts',
] as const;

/**
 * One scope's queues for the caller: a chat writer reads the rows as the
 * host projects them; any other caller reads `hasAttachments` in place of
 * host-local attachment paths, file references and prompt contexts.
 */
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
type ChatSendMessageRequest = PersistedHostQueuedMessage['request'];
type ChatQueueTarget = Parameters<ChatQueueService['cancel']>[0];

export interface DaemonChatQueueHandle {
  readonly service: ChatQueueService;
  /** Clears any scheduled timers without mutating persisted state. */
  dispose(): void;
}

type ChatQueueDependencies = ConstructorParameters<typeof ChatQueueService>[0];

/**
 * CAN-9199 CQ-1: the live turn execution the daemon queue drains into. The
 * chat host passes one only where it composes turn attempts (CAN-9199
 * L2-1'); without one the queue keeps its fail-closed defaults: dispatch and
 * cancel refuse `execution_uncomposed`, no provider turn reads active, and
 * drains stay held.
 */
export interface DaemonChatQueueExecutionSeam {
  readonly dispatch: ChatQueueDependencies['dispatch'];
  readonly cancel: ChatQueueDependencies['cancel'];
  readonly hasActiveProviderTurn: ChatQueueDependencies['hasActiveProviderTurn'];
}

export interface DaemonChatQueueServiceOptions {
  readonly repository: ChatStateV2Repository;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
  /** Absent in production until the daemon agent worker composes. */
  readonly execution?: DaemonChatQueueExecutionSeam;
  /**
   * CAN-9199 CQ-2c-0: releases a watcher's chat delivery authority when the
   * queue drops its send unsent (a deletion's discard, a cancel), as
   * Electron main's queue does. The watcher receipts live in main's App
   * Advisor store, which the daemon does not serve yet, so production
   * passes none; the queue then releases nothing, as before.
   */
  readonly releaseWatcherAuthority?: (deliveryId: string) => void;
  /**
   * CAN-9909 D3: the canonical turn ownership the queue admits by and a
   * park's wake check reads (OQ-4). Production passes none until D5a.
   */
  readonly ownership?: ChatQueueOwnershipPort;
}

export interface DaemonChatCommandFingerprintClaim {
  /** Marks the key as settled so later operations with different params conflict. */
  settle(): void;
  /** Releases an unsettled hold after a conflict or thrown error. */
  release(): void;
}

/**
 * Scope-partitioned command-key fingerprint store shared across daemon chat
 * write modules (lifecycle + queue) so reusing a commandId across operations
 * or with different parameters conflicts instead of replaying another op's
 * receipt.
 */
export interface DaemonChatCommandFingerprints {
  claim(key: string, fingerprint: string): DaemonChatCommandFingerprintClaim;
}

export interface DaemonChatQueueModuleOptions {
  /**
   * CAN-9199 L2-1': the queue runs with live execution (the host composed
   * its turn attempts), so Run now / Send now force the row once the chat's
   * turn ownership is known; absent, force refuses `execution_uncomposed`
   * after its row checks.
   */
  readonly liveExecution?: {
    readonly ownershipKnown: (target: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    }) => Promise<boolean>;
  };
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly getQueue: () => ChatQueueService | undefined;
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly now?: () => number;
  readonly commandFingerprints?: DaemonChatCommandFingerprints;
  /**
   * Wraps the module before it is served: the chat host passes the S27a
   * scope admission (`wrapChatModuleWithScopeAdmission`) here, as it does for
   * the lifecycle module. It wraps outside this module's command keys, so a
   * fenced scope's answer binds no command key, and an admitted queue write
   * is counted while it runs so a new fence waits for it to drain.
   */
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
  /**
   * CAN-9199 CQ-2c-0: runs a snapshot's hydration from chat storage admitted
   * as a chat command is, so a deletion fence begun meanwhile waits for it
   * and its freeze sees every row it hydrated. Answers false, running
   * nothing, while a fence holds the scope: a fenced read hydrates no row
   * the fence's freeze never captured.
   */
  readonly admitHydration?: (
    scope: ScopeKey,
    hydrate: () => Promise<void>,
  ) => Promise<boolean>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * The sha256 binding of one queue request: its operation name and canonical
 * params (everything but `_meta`). The daemon stamps it on every durable
 * receipt it writes, and a stored receipt replays only under the same one.
 */
function queueRequestFingerprint(
  operation: (typeof DAEMON_CHAT_QUEUE_OPERATIONS)[number],
  params: QueueParams,
): string {
  const { _meta: _ignored, ...canonical } = params;
  void _ignored;
  return createHash('sha256')
    .update(stableStringify([operation, canonical]) ?? 'null')
    .digest('hex');
}

function commandFingerprintKeyAndHash(
  operation: string,
  params: unknown,
): { readonly key: string; readonly fingerprint: string } | null {
  if (!isPlainRecord(params)) return null;
  const commandId = params['commandId'];
  if (typeof commandId !== 'string' || commandId.length === 0) return null;
  const meta = params['_meta'];
  if (isPlainRecord(meta) && meta['idempotencyKey'] !== commandId) {
    // Let the instruction handler reject mismatched idempotency keys as invalid_argument.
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
  const key = JSON.stringify([projectId, worktreeId, commandId]);
  const fingerprint = createHash('sha256')
    .update(stableStringify([operation, canonical]) ?? 'null')
    .digest('hex');
  return { key, fingerprint };
}

/**
 * Builds the bounded command-key fingerprint store shared between chat write
 * modules composed in `apps/core-daemon/src/chat-host.ts`.
 */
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

/**
 * Wraps a chat write module's instruction handlers with the shared command-key
 * fingerprint store so command IDs claimed by lifecycle writes conflict when
 * reused by queue instructions (and vice versa), without altering the wrapped
 * module's name or definitions.
 */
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
        if (isPlainRecord(result) && result['outcome'] === 'conflict') {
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

/** Workflow assistant scopes stay behind Electron main's owner guard. */
function assertScopeServed(scope: ScopeKey): void {
  const project = scope.projectId.toLowerCase();
  const worktree = scope.worktreeId.toLowerCase();
  if (
    project === PIPELINE_EDITOR_PROJECT_ID ||
    isWorkflowAssistantScopeId(scope.worktreeId) ||
    isWorkflowAssistantScopeId(worktree) ||
    isLegacyWorkflowArchiveScopeId(scope.worktreeId) ||
    isLegacyWorkflowArchiveScopeId(worktree)
  ) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Workflow assistant chats are not managed here.',
      retry: { kind: 'never' },
    });
  }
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

/**
 * Translates scope, confinement, and storage errors into fixed-message typed
 * errors valid under the queue instructions' keyed error schema.
 */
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
    if (candidate instanceof DaemonWorkspacePathTransientError) {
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
    if (candidate instanceof ChatStateRepositoryLoadError) {
      return new CanopyOperationError(
        {
          kind: 'unavailable',
          message: 'Chat storage could not be loaded.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
  }
  return null;
}

/** Reopens an answered async question when its queued answer is edited or cancelled. */
function reopenAsyncQuestionMutations(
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

function buildRestoredUserMessage(
  request: ChatSendMessageRequest,
  existingMessage: PersistedMessage,
): PersistedMessage {
  const autoResume = readAutoResumeMetadata(request.autoResume);
  return {
    id: request.userMessageId,
    role: 'user',
    ...(autoResume ? { autoResume } : {}),
    userMessageSource: autoResume
      ? 'auto_resume'
      : chatAgentSent(request.agentSent)
        ? 'agent'
        : request.watcherFired
          ? 'watcher'
          : request.initiationSource === 'hook'
            ? 'hook'
            : 'human',
    ...(request.agentSent ? { agentSent: request.agentSent } : {}),
    ...(request.remoteInput === true ? { remoteInput: true } : {}),
    timestamp: existingMessage.timestamp,
    blocks: [
      ...(request.fileReferences?.length
        ? [
            {
              type: 'file_references' as const,
              references: request.fileReferences,
            },
          ]
        : []),
      { type: 'text' as const, text: request.text },
    ],
    ...(request.attachmentPaths?.length
      ? { attachmentPaths: request.attachmentPaths }
      : {}),
    ...(request.attachmentPromptContexts?.length
      ? { attachmentPromptContexts: request.attachmentPromptContexts }
      : {}),
    ...(request.inputMode && !(autoResume && !autoResume.resendsUserMessage)
      ? { inputMode: request.inputMode }
      : {}),
    ...(request.watcherFired ? { watcherFired: request.watcherFired } : {}),
    ...(request.contextProjectId !== undefined
      ? { contextProjectId: request.contextProjectId }
      : {}),
    ...(existingMessage.handoffPending
      ? { handoffPending: true as const }
      : {}),
  };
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

function reconcileDaemonHostQueue(
  repository: ChatStateV2Repository,
  now: () => number,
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
      write?.beforePublish?.();
      return;
    }
    await repository.transactWith(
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
        const previousDispatchingRow = previous.queuedMessages?.find(
          (message) =>
            message.dispatching === true &&
            message.request.userMessageId ===
              previous.activeTurn?.userMessageId,
        );
        const takenByClaims = queueCopiesTakenByClaims(tab?.inputDelivery);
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
        for (const message of previous.queuedMessages ?? []) {
          if (
            message.admitting !== true ||
            representedUserMessageIds.has(message.request.userMessageId) ||
            // CQ-1: a cancelled (possibly recovered) admission stays cancelled.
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
        // CAN-9909 D3: a row bound to a live launch attempt stays until its
        // drain or a cancel, whatever this process's queue holds in memory:
        // a parked or held (claimed, outcome unknown) row first in line, an
        // AQ-6 queued send in its place.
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
        for (const head of [false, true]) {
          const rows = (previous.queuedMessages ?? [])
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
          const ids = rows.map(({ id }) => id);
          if (head) {
            nextQueuedMessages.unshift(...rows);
            nextQueuedMessageIds.unshift(...ids);
          } else {
            nextQueuedMessages.push(...rows);
            nextQueuedMessageIds.push(...ids);
          }
        }
        // Preserve live canonical turn statuses (`starting`, `streaming`,
        // `awaiting_input`, `completing`) the way desktop's
        // `projectReceiptRuntime` does so a queue edit/move/cancel never
        // clobbers an active turn's status down to `queued` or `idle`.
        const hasLiveStatus =
          LIVE_TURN_STATUSES.has(previous.status) ||
          previous.turn?.current !== undefined;
        const status = hasLiveStatus
          ? previous.status
          : !turnActive && nextQueuedMessageIds.length > 0
            ? 'queued'
            : previous.status === 'queued' && nextQueuedMessageIds.length === 0
              ? 'idle'
              : previous.status;
        const timestamp = now();
        const mutations: ChatMutation[] = [
          {
            type: 'runtime.patched',
            chatId: target.chatId,
            runtime: {
              ...previous,
              status,
              queuedMessageIds: nextQueuedMessageIds,
              queuedMessages: nextQueuedMessages,
              ...(turnActive && activeTurnUserMessageId
                ? {
                    activeTurn:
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
        const restoredAsyncQuestionId =
          mutation?.type === 'edit'
            ? mutation.restoredAsyncQuestionId
            : mutation?.type === 'cancel'
              ? mutation.request.asyncQuestionId
              : undefined;
        if (restoredAsyncQuestionId) {
          mutations.push(
            ...reopenAsyncQuestionMutations(
              current.tabsFile.pendingQuestions,
              target.chatId,
              restoredAsyncQuestionId,
            ),
          );
        }
        if (mutation?.type === 'edit') {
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
                mutation.request,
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
                    row.state !== 'picked-up'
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
          if (!mutation.keepPromptAsFailed) {
            mutations.push({
              type: 'message.removed',
              chatId: target.chatId,
              messageId: mutation.request.userMessageId,
            });
          }
          if (tab) {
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
        ...(write ? { onQueued: write.onQueued } : {}),
        ...(write?.beforePublish ? { beforePublish: write.beforePublish } : {}),
      },
    );
  };
}

/**
 * Hydrates persisted queue rows for one chat from `ChatStateV2Repository` into
 * the daemon's `ChatQueueService` (idempotent per row id).
 */
function hydratePersistedQueueForChat(
  queue: ChatQueueService,
  state: ChatState,
  chatId: string,
): void {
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
  for (const message of orderedMessages) {
    if (takenByClaims.has(message.id)) continue;
    const ledgerRow = queuedLedgerRowFor(message);
    const baseOptions = {
      ...(ledgerRow?.ordinaryOnly === true ? { ordinaryOnly: true } : {}),
      ...(tab.aiCreditsNoBillingSource ? { creditRefused: true } : {}),
      ...(message.revision !== undefined ? { revision: message.revision } : {}),
    };
    if (message.dispatching === true && !durableQueueIds.has(message.id)) {
      queue.hydratePersistedInput(
        message.request,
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
      message.request,
      message.id,
      message.origin,
      message.enqueuedAtMs,
      message.authenticationAttemptId,
      message.requiredAccountProxyConnectionId,
      baseOptions,
    );
  }
  if (inputLedger) {
    for (const row of [...inputLedger.rows]
      .filter(
        (candidate) =>
          candidate.state === 'queued' && durableQueueIds.has(candidate.id),
      )
      .sort((left, right) => left.createdAt - right.createdAt)) {
      queue.hydratePersistedInput(
        row.payload,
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
}

/**
 * CAN-9909 D3 (OQ-4): the waking turn a launch attempt parks behind, read
 * from the daemon queue's own canonical ownership; none without one.
 */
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

/**
 * CAN-9909 D3: the queue row a park commits with the attempt, first in line
 * ahead of every later send. A dequeued send keeps its own row (identity,
 * origin, settings, original time); a direct send gets one from its
 * committed prompt. Undefined when the chat or the prompt is gone.
 */
export function daemonChatQueueHandBack(
  now: () => number = Date.now,
): (
  current: ChatState,
  record: { readonly chatId: string; readonly messageId: string },
  scope: ScopeKey,
) => { queueEntryId: string; mutations: ChatMutation[] } | undefined {
  return (current, { chatId, messageId }, scope) => {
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
    const row: PersistedHostQueuedMessage = {
      ...(kept ?? {
        id: randomUUID(),
        request: {
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId,
          userMessageId: messageId,
          text: text?.type === 'text' ? text.text : '',
        },
        origin: 'desktop' as const,
        enqueuedAtMs: prompt?.timestamp ?? now(),
      }),
    };
    delete row.dispatching;
    return {
      queueEntryId: row.id,
      mutations: [
        {
          type: 'runtime.patched',
          chatId,
          runtime: {
            ...runtime,
            queuedMessageIds: [
              row.id,
              ...runtime.queuedMessageIds.filter((id) => id !== row.id),
            ],
            queuedMessages: [row, ...rows.filter(({ id }) => id !== row.id)],
            lastActivityAt: now(),
          },
        },
      ],
    };
  };
}

/** The fail-closed execution every daemon queue runs with today. */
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

/**
 * CAN-9199 CQ-1 (ported from desktop `reconcileScopeRuntime`): an
 * `admitting` row a quit or crash left behind, which no durable queue row,
 * transcript message or input delivery row holds. The daemon writes no
 * admitting rows of its own, so every one it reads is left over from an
 * earlier writer (Electron main before the handover, or a crash) and none has
 * an admission still running here.
 */
async function recoveredAdmittingRows(
  repository: ChatStateV2Repository,
  scope: ScopeKey,
  state: ChatState,
  chatId: string,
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
    const { userMessageId } = message.request;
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
    if (await repository.hasMessage(scope, chatId, userMessageId)) continue;
    recovered.push(message);
  }
  return recovered;
}

/**
 * Recovers the leftover admitting rows of one chat into the daemon queue.
 * A local row returns to the queue as main does after a restart. A remote
 * row's pairing check did not survive the restart (CAN-7877), so it never
 * reaches the queue: a write path rejects its command and drops the row, and
 * a read only leaves it out.
 */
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
  const candidates = await recoveredAdmittingRows(
    repository,
    scope,
    state,
    chatId,
  );
  if (candidates.length === 0) return;
  // As desktop does: hold the scope's hydration open, and recover only a row
  // the current state still holds as admitting. The read snapshot can be
  // stale by now: a cancel that committed since must not bring it back.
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

/** Recovers one leftover admitting row; see recoverAdmittingQueueRowsForChat. */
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
  // Desktop names an admission `admission:<userMessageId>`, which no queue
  // instruction accepts as an entry id; the recovered row takes a valid id
  // so it can be cancelled, edited, moved, locked or forced. A message id
  // that cannot form one stays out of the queue (fail closed).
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

/**
 * CAN-9199 CQ-2c-0: clears a deleted scope's stored queued rows, as the
 * queue deletion's commit clears them from memory, so the next snapshot
 * hydrates none of them back. The chats stay. A scope a wipe already
 * removed has nothing to clear; nothing is written for a scope with no
 * stored queue.
 */
export async function discardStoredScopeQueue(
  repository: ChatStateV2Repository,
  scope: ScopeKey,
  /** Called as the discard's publication starts: from then on it may apply. */
  onWrite?: () => void,
  /**
   * Throws unless `scope` still resolves to the storage the fence froze. A
   * caller passes `scope` pinned to that storage (`PinnedChatScopeKey`), so
   * the listing, each prompt lookup and the transaction refuse another
   * storage before loading it; this live check runs before the listing,
   * after the lookups and as the publication's last guard, so a remap
   * meanwhile fails the discard before anything is written.
   */
  assertFencedStorage: () => void = () => undefined,
): Promise<void> {
  assertFencedStorage();
  await repository.getRevision(scope);
  if (repository.isAbsentScope(scope)) return;
  const listing = await repository.getState(scope, { pageOnly: true });
  assertFencedStorage();
  const chatIds = [
    ...new Set([
      ...Object.entries(listing.runtimeByChatId).flatMap(([chatId, runtime]) =>
        hasQueuedRuntime(runtime) ? [chatId] : [],
      ),
      ...listing.tabsFile.tabs.flatMap((tab) =>
        hasQueuedInput(tab) ? [tab.id] : [],
      ),
    ]),
  ];
  if (chatIds.length === 0) return;
  // A send keeps its async answer only when its prompt reached the
  // transcript. A transaction loads a bounded transcript view, so each
  // answering send's prompt is looked up by id in the durable transcript
  // first. The scope's fence holds, so no send lands before the discard.
  // An answer still queued for delivery in the input ledger is looked up
  // alike: desktop may have committed its prompt and exited before the
  // acceptance event moved its row on.
  const sentPrompts = new Set<string>(); // `${chatId}\0${userMessageId}`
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
    (current) => {
      const mutations: ChatMutation[] = chatIds.flatMap((chatId) => {
        const runtime = current.runtimeByChatId[chatId];
        const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
        const patched: ChatMutation[] = [];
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
        // A discarded send that answered an async question takes its answer
        // with it: the question reopens, as a cancelled answer's does. Only a
        // send whose prompt reached the transcript keeps its answer, whatever
        // its `dispatching` flag says: hydration puts a recovered dispatching
        // row back at the queue head as unsent, and a later queue save then
        // stores it without the flag though its prompt may have been sent.
        // The same (chat, prompt) check holds for a ledger row still queued.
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
        // An input row still queued for delivery (an agent send Electron
        // main recorded before the handover) is a queued send too: it is
        // cancelled with the rest, never left pending for a later delivery.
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
      // A concurrent writer cleared them first: commit no change.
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

/**
 * Drops a remote admission a restart left admitting and rejects its command,
 * so the controller sees the refusal and nothing is sent. An answer's
 * question opens again while that answer still owns it (as desktop does).
 */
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
      // Per command: a retry may reuse the message id (CAN-7877).
      mutationId: `${chatId}:${commandId}:recovered-remote-rejected`,
      commandResult: {
        commandId,
        outcome: 'rejected',
        // Named so core.chat.send.receipt reads it back as this chat's send.
        entityId: chatId,
        messageId: userMessageId,
        reason: CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE,
      },
      chatIds: [chatId],
    },
  );
}

/**
 * CAN-9199 CQ-2a: rejects the remote admissions a restart left admitting in
 * one scope, as desktop does on its first reconcile of a loaded scope, so a
 * controller is answered without waiting for the next queue write in its
 * chat. Local admissions are left for the queue to recover. Each rejection
 * is keyed by its remote command id, so a repeat writes nothing.
 */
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

/** The fence registry calls a scope load needs (`ChatScopeFenceRegistry`). */
interface ScopeLoadFences {
  isFenced(scope: ScopeKey): boolean;
  runAdmitted<T>(scope: ScopeKey, run: () => Promise<T>): Promise<T>;
}

/**
 * CAN-9199 CQ-2a: wraps the chat reads module so the first
 * `core.chat.snapshot.get` of a scope on this daemon (the scope load a window
 * opens with) answers that scope's leftover remote admissions first. It runs
 * only after the read itself was admitted and confined, only where the
 * daemon writes chat storage, never inside a deletion fence, and once per
 * scope; a failed pass is reported and retried on the next load, and never
 * fails the read.
 */
export function withScopeLoadAdmissionRejection(
  module: RuntimeModule,
  options: {
    readonly ownership: readonly StorageOwnershipRow[];
    readonly getRepository: () => ChatStateV2Repository | undefined;
    readonly getFences: () => ScopeLoadFences | undefined;
    readonly onError?: (error: unknown, context: string) => void;
  },
): RuntimeModule {
  const read = module.handlers.queries['core.chat.snapshot.get'];
  if (!read) return module;
  // Per scope: the pass's rejection count, or null when it did not run.
  const loaded = new Map<
    string,
    { readonly pass: Promise<number | null>; settled: boolean }
  >();
  const load = async (scope: ScopeKey): Promise<number | null> => {
    const repository = options.getRepository();
    const fences = options.getFences();
    if (!repository || fences?.isFenced(scope)) return null;
    try {
      const run = (): Promise<number> =>
        rejectLeftoverRemoteAdmissions(repository, scope);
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
    // A read that starts after the pass settled already sees its result.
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
      void created.pass.then(() => {
        created.settled = true;
      });
      entry = created;
      loaded.set(key, entry);
    }
    const rejected = await entry.pass;
    if (rejected === null) {
      if (loaded.get(key) === entry) loaded.delete(key);
      return first;
    }
    // Every read that may have started before the pass committed answers
    // from storage as it is now.
    return !settledBefore && rejected > 0 ? read(params, context) : first;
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

/**
 * Builds the daemon-owned `ChatQueueService` over `ChatStateV2Repository`.
 * Drains stay held until live turn execution composes (S29b/S31b).
 */
export function createDaemonChatQueueService(
  options: DaemonChatQueueServiceOptions,
): DaemonChatQueueHandle {
  const now = options.now ?? Date.now;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const execution = options.execution ?? REFUSING_QUEUE_EXECUTION;
  const service = new ChatQueueService({
    dispatch: (...args): ReturnType<DaemonChatQueueExecutionSeam['dispatch']> =>
      execution.dispatch(...args),
    cancel: (...args): ReturnType<DaemonChatQueueExecutionSeam['cancel']> =>
      execution.cancel(...args),
    settleCancelledTurn: (): void => undefined,
    hasActiveProviderTurn: (
      ...args
    ): ReturnType<DaemonChatQueueExecutionSeam['hasActiveProviderTurn']> =>
      execution.hasActiveProviderTurn(...args),
    hasPendingProviderContinuation: (): boolean => false,
    // CAN-9910 row 35: whether a dispatched turn is an automation run's.
    isAutomationRunInput,
    ...(options.releaseWatcherAuthority && {
      releaseWatcherAuthority: options.releaseWatcherAuthority,
    }),
    ...(options.ownership && { ownership: options.ownership }),
    // L2-1': a composed queue issues its dispatch capabilities over the
    // host's own turn ownership, never Electron main's process registry.
    ...(options.execution &&
      options.ownership && {
        authorization: new ChatDispatchAuthorizationRegistry(options.ownership),
      }),
    persistRuntime: reconcileDaemonHostQueue(options.repository, now),
    hasCommittedMessage: (target, userMessageId): Promise<boolean> =>
      options.repository.hasMessage(
        { projectId: target.projectId, worktreeId: target.worktreeId },
        target.chatId,
        userMessageId,
      ),
    broadcast: (): void => undefined,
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
  service.holdDrainsForStartup();
  return {
    service,
    dispose: () => {
      for (const handle of timers) clearTimeout(handle);
      timers.clear();
    },
  };
}

interface CommandBinding {
  readonly fingerprint: string;
  holders: number;
  inFlight?: Promise<QueueResult>;
  settled?: QueueResult;
}

/**
 * Registers `core.chat.queue.entry.cancel` and `core.chat.queue.entry.update`
 * on the daemon chat host over its composed `ChatQueueService` and
 * `ChatStateV2Repository`.
 */
export function createDaemonChatQueueModule(
  options: DaemonChatQueueModuleOptions,
): RuntimeModule {
  const commandFingerprints =
    options.commandFingerprints ?? createDaemonChatCommandFingerprints();
  const bindings = new Map<string, CommandBinding>();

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

  /** The scope's id and served-scope checks, which every operation runs. */
  const admitScope = (scope: ScopeKey): void => {
    try {
      validateChatScopeIds(scope.projectId, scope.worktreeId);
    } catch {
      throw invalid('Invalid chat scope identifier.');
    }
    assertScopeServed(scope);
  };

  /**
   * `admitScope`, then the workspace port's served-scope gate (served kind,
   * W5 manifest, the derived path's confinement) and, unless `servedOnly`,
   * the scope's chat storage confinement, which walks its directories: for
   * an operation that opens chat storage.
   */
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
    /**
     * Checks a replayed outcome against live state before answering. A lock
     * is a lease: its cached success may have been released and taken by
     * another acquisition since (CAN-4112).
     */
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

  /**
   * A replayed lock acquisition confirms only while the same acquisition
   * still holds the live lease, as a repeat through `setEditLock()` would.
   * Released, or taken by another acquisition since, it answers the typed
   * refusal a fresh competing acquisition gets, never success (CAN-4112).
   */
  const revalidateLockReplay =
    (params: UpdateParams, acquisitionId: string | undefined) =>
    async (replayed: QueueResult): Promise<QueueResult> => {
      if (replayed.outcome !== 'already_applied') return replayed;
      const scope: ScopeKey = {
        projectId: params.scope.workspaceId,
        worktreeId: params.scope.worktreeId,
      };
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
    queueResult: ChatQueueMutationResult,
    isMove: boolean,
  ): Promise<QueueResult> => {
    const revision = await repository.getRevision(scope);
    if (queueResult === 'conflict') {
      return receiptResult(commandId, revision, 'conflict', {
        reason: QUEUE_ENTRY_REVISION_CONFLICT_REASON,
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
    const scope: ScopeKey = {
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
    };
    await confine(scope);
    const { repository, queue } = requireHost();
    try {
      const receipt = await repository.getReceipt(scope, params.commandId);
      // A stored receipt replays only for the exact request that wrote it:
      // same operation, same params. One another operation wrote (a send, a
      // lifecycle write, a desktop-prepared create, the other queue
      // instruction) or that carries no binding this host can check
      // conflicts, so a cancel never acknowledges itself through an update's
      // or a send's receipt without cancelling anything.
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
      if (
        executionOptions.checkExpectedRevision &&
        params.expectedRevision !== undefined
      ) {
        await repository.assertExpectedRevision(scope, params.expectedRevision);
      }
      // CQ-1: the hydration guard holds until this command's own save
      // settles, success or failure. While a cancel's save is pending, a
      // read that ends meanwhile cannot prune the cancelled row's id, so a
      // concurrent edit that still reads the row from storage skips it
      // instead of restoring it.
      const endHydration = queue.beginInputHydration(
        scope.projectId,
        scope.worktreeId,
      );
      try {
        const state = await repository.getState(scope, {
          chatIds: [params.chatId],
        });
        hydratePersistedQueueForChat(queue, state, params.chatId);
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

  /**
   * The queue rows of one worktree scope, hydrated from chat storage. A read
   * never drains or dispatches: the startup hold stays as it was.
   */
  const readSnapshot = async (
    params: SnapshotParams,
    context: CanopyHandlerContext,
  ): Promise<SnapshotResult> => {
    requireDaemonWriter();
    const scope: ScopeKey = {
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
    };
    // A turns-only read opens no chat storage, so it keeps the served-scope
    // gate but skips the storage confinement walk (a large history would
    // delay a live turn's lookup).
    await confine(scope, { servedOnly: params.runningTurnsOnly === true });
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
    // CAN-9199 CQ-2c-0: a turns-only read answers from the daemon queue
    // alone. A running turn's chat is always live in it (its dispatch put it
    // there), so the read hydrates and recovers nothing and reads no chat
    // storage. It carries no queued row, so no host path reaches its caller
    // whatever grants its session holds; a full read keeps the strict v1
    // answer an older reader parses.
    if (params.runningTurnsOnly) {
      // A Bot scope keeps the registry and Labs admission a full read's
      // repository runs (an unknown custom Bot refuses
      // bot_storage_unavailable), still opening no chat storage.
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
      const runningTurns = queue
        .chatIdsWithEntries(scope.projectId, scope.worktreeId)
        .flatMap((chatId) => {
          const target = {
            projectId: scope.projectId,
            worktreeId: scope.worktreeId,
            chatId,
          };
          const userMessageId = queue.runningTurnUserMessageId(target);
          if (!userMessageId) return [];
          // CAN-9910 row 35: an automation run's turn, which nobody watches.
          return queue.runningAutomationTurn(target)
            ? [{ chatId, userMessageId, automation: true as const }]
            : [{ chatId, userMessageId }];
        });
      return runningTurns.length > 0
        ? { snapshots: [], runningTurns }
        : { snapshots: [] };
    }
    // CQ-1: the hydration guard holds for the whole read, so a cancel that
    // commits meanwhile keeps its row id known to the queue rather than
    // pruning it, and each chat hydrates from its current state, not from a
    // scope snapshot taken before an earlier chat's recovery awaited. A
    // durably cancelled row in another chat never comes back.
    const endHydration = queue.beginInputHydration(
      scope.projectId,
      scope.worktreeId,
    );
    // A fenced scope answers its frozen in-memory rows.
    const hydrate = async (): Promise<void> => {
      const listing = await repository.getState(scope, { pageOnly: true });
      for (const [chatId, listed] of Object.entries(listing.runtimeByChatId)) {
        if ((listed?.queuedMessages?.length ?? 0) === 0) continue;
        const state = await repository.getState(scope, { chatIds: [chatId] });
        if ((state.runtimeByChatId[chatId]?.queuedMessages?.length ?? 0) === 0)
          continue;
        hydratePersistedQueueForChat(queue, state, chatId);
        await recoverAdmittingQueueRowsForChat(
          repository,
          queue,
          scope,
          state,
          chatId,
          'read',
        );
      }
    };
    try {
      if (options.admitHydration) await options.admitHydration(scope, hydrate);
      else await hydrate();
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
    return projectQueueSnapshots(
      queue.getWorktreeSnapshots(scope.projectId, scope.worktreeId),
      context.caller.grants.includes('core.chat.write'),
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
        /**
         * Run now / Send now. The row is found and fenced as in process;
         * with live execution composed (L2-1') the queue forces it, else it
         * is refused before any change.
         */
        'core.chat.queue.entry.force': async (
          params,
          context,
        ): Promise<QueueResult> => {
          admit(params, context);
          validateQueueParams(params);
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
                // Its dispatch authorization reads the chat's ownership.
                const known = await options.liveExecution.ownershipKnown({
                  ...scope,
                  chatId: params.chatId,
                });
                const outcome = !known
                  ? 'busy'
                  : await queue.force(
                      { ...scope, chatId: params.chatId },
                      params.entryId,
                      {
                        commandId: params.commandId,
                        outcome: 'applied',
                        entityId: params.chatId,
                        queueRequestFingerprint: fingerprint,
                      },
                      guard,
                    );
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
                const outcome = await queue.cancel(
                  { ...scope, chatId: params.chatId },
                  params.entryId,
                  durableCommandResult,
                  guard,
                );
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
          if (params.mutation.kind === 'steer') {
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
          validateQueueParams(params);
          const { mutation } = params;
          // Desktop excludes chat.set_queued_message_edit_lock from both
          // durable receipts (CAN-4112 D7) and expectedRevision checks
          // (`requiresExpectedRevision` in chat-state-service.ts).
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
                  checkExpectedRevision: !isLock,
                },
                async (repository, queue, scope, guard) => {
                  const durableCommandResult = {
                    commandId: params.commandId,
                    outcome: 'applied' as const,
                    entityId: params.chatId,
                    queueRequestFingerprint: fingerprint,
                  };
                  if (mutation.kind === 'edit') {
                    const attachments = mutation.attachments;
                    const outcome = await queue.edit(
                      {
                        ...scope,
                        chatId: params.chatId,
                        entryId: params.entryId,
                        text: mutation.text,
                        ...(mutation.inputMode
                          ? { inputMode: mutation.inputMode }
                          : {}),
                        // `clear` replaces with none; `replace` sets exactly these.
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
                    const outcome = await queue.move(
                      { ...scope, chatId: params.chatId },
                      params.entryId,
                      mutation.beforeEntryId,
                      durableCommandResult,
                      guard,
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
                  // `lock` is a lease, not a durable queue change (CAN-4112 D7).
                  // Only the lock call is guarded: a failure mapping an
                  // acquired lock must not read as a rejected one.
                  let lockOutcome: Awaited<
                    ReturnType<typeof queue.setEditLock>
                  >;
                  try {
                    lockOutcome = await queue.setEditLock(
                      { ...scope, chatId: params.chatId },
                      params.entryId,
                      mutation.locked,
                      mutation.acquisitionId,
                      guard,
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
