import { createHash, randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { CoreChatTurnRuns } from '@canopy/core-runtime/node/agent/turns';
import {
  ChatScopePathEscapeError,
  validateChatScopeIds,
} from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { withTurnEnd } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-ends';
import { isInputLedger } from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import {
  ChatStateRepositoryLoadError,
  ChatStateRevisionConflictError,
} from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  IdentifierValidationError,
  validateId,
} from '@canopy/core-runtime/node/identifiers';
import {
  evaluateStorageWrite,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CoreChatAgentSendAcceptanceSchema,
  CoreChatTurnLaunchReceiptSchema,
  CORE_CHAT_MESSAGE_ADMITTED_SINCE_CHANGED,
  CORE_INSTRUCTION_DEFINITIONS,
  type CanopyInstructionParams,
  type CanopyInstructionResult,
} from '@canopy/protocol/canopy-core';
import {
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import { readAutoResumeMetadata } from '@canopy/protocol/remote-control/shell';
import {
  CHAT_SEND_STEERED_REASON,
  parseChatAgentSentInfo,
  type ChatAgentSentInfo,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import { steerRow } from './chat-host-steer';
import { chatAgentSent } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import {
  DAEMON_CHAT_AGENT_SEND_GRANT,
  isChatTurnAgentSend,
  isChatScopeWriterLockError,
  retiredChatScopeReason,
} from './chat-host-ports';
import {
  type DaemonChatCommandFingerprints,
  wrapChatModuleWithSharedCommandFingerprints,
} from './chat-host-queue';
import {
  assertDerivedChatStorageConfined,
  unservedScope,
  unwrapCauseChain,
} from './chat-host-reads';
import { DaemonRepositoryPortRefusalError } from './chat-repository-port';
import {
  chatTurnLaunchRefused,
  readChatTurnLaunchReceipt,
  retryStillOwnsChat,
  type DaemonChatRetryProof,
  type DaemonChatTurnAttempts,
  type DaemonChatTurnAttemptsOptions,
  type DaemonChatTurnLaunchReceipt,
} from './chat-turn-launch';
import {
  assertSendLiveShareQuote,
  type DaemonLiveShareQuotes,
} from './chat-live-share-quotes';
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
 * The daemon chat messaging module (CAN-9199 S31a): serves
 * `core.chat.message.send` over the chat host's `ChatStateV2Repository` and
 * its `CoreChatTurnRuns`.
 *
 * - `origin.kind: 'terminalInitialPrompt'` is served in full, as Electron
 *   main's `commitTerminalInitialPrompt` does it: one transaction appends the
 *   user message and its open `turn_timer`, names a placeholder-titled chat
 *   from the prompt, and writes the keyed receipt. A managed-terminal input
 *   the durable ledger retains for a native automation run is committed from
 *   that row. An agent-sent input is refused typed before any write: its
 *   sender context (bots, cowork, App Advisor) is revalidated only by main.
 * - A standard send checks scope, retired scopes, the cloud-only and
 *   main-only fields, the chat and its runtime, then hands its turn to the
 *   host's `CoreChatTurnRuns`. A turn without a portable launch is refused by
 *   every worker with `worker.agent.runLaunchUnavailable`, and the daemon
 *   cannot build a launch yet (S31b / Lane 3). Electron main answers a send
 *   whose dispatch fails before any provider accepted it with `applied`,
 *   `turnDispatch: 'failed'` and the reason, after recording the turn's
 *   unaccepted `failed` end. The daemon writes that same end state, user
 *   message, closed timer, `unacceptedTurnEnds`, `turnEnds`, a `failed`
 *   runtime and the keyed receipt, in ONE transaction after the hand-off, so
 *   no admitted message is ever left without its end, even across a crash.
 * - A send to a chat whose runtime shows an unfinished turn (which would
 *   queue or steer) is refused `execution_uncomposed` before any write.
 *   With turn attempts composed (CAN-9909 D3, AQ-6) it queues instead: its
 *   row and its attempt, minted with the row's queueEntryId, commit in ONE
 *   transaction and it answers `applied` + `launchReceipt`.
 * - Keyed idempotency: scope-partitioned command keys bind
 *   `[operation, params]` (without `_meta`); settled outcomes replay as
 *   `already_applied`, and the repository's durable receipt replays after a
 *   restart only under the same binding (`sendRequestFingerprint`), which
 *   both receipt writers store; a receipt without one answers conflict.
 * - Ownership: `chat_storage_v2` and `chat_storage_manifests` must admit the
 *   daemon before any I/O; otherwise `capability_unavailable` `ownership`.
 */

/** The messaging instructions this module registers, sorted. */
export const DAEMON_CHAT_MESSAGING_OPERATIONS = [
  'core.chat.message.send',
] as const;

export const DAEMON_CHAT_MESSAGING_MODULE = 'core.daemon.chat-messaging';

/**
 * CAN-9909 SO-1: the marker only the launching desktop's proven peer holds
 * (composed through `DAEMON_CHAT_EVENTS_PEER_GRANTS` in `chat-host-events.ts`,
 * which `daemon.ts` grants strictly under `peer && window === null` when the
 * chat host is composed; windows, the CLI, the bridge, Portal and other peers
 * never get it). Only its holder may send an agent send's facts (`agentSend`);
 * Electron main resolved that sender against its own live sessions and keeps
 * revalidating it.
 */
export { DAEMON_CHAT_AGENT_SEND_GRANT };

/** The `reason` of a standard send whose turn no worker could launch. */
export const DAEMON_CHAT_TURN_LAUNCH_UNAVAILABLE_REASON =
  'This core cannot start agent turns yet.';

const TURN_NOT_STARTED_REASON = 'The agent turn could not be started.';
const REASON_CHAT_CHANGED = 'The chat changed since this command read it.';
const REASON_NOT_SAVED = 'The message was not saved.';
const REASON_READ_ONLY = 'This chat is read-only.';
const REASON_KEY_REUSED =
  'This idempotency key was used with other parameters.';

/** The longest message text this module stores, as the lifecycle module bounds text. */
const MAX_TEXT_LENGTH = 512 * 1024;

const MESSAGING_WRITE_NAMESPACES = [
  'chat_storage_v2',
  'chat_storage_manifests',
] as const;

/** Statuses of a turn that has not finished: a send would queue or steer. */
const UNFINISHED_RUNTIME_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

const MAX_BOUND_COMMAND_KEYS = 4_096;
const TITLE_MAX_LENGTH = 40;

type SendParams = CanopyInstructionParams<'core.chat.message.send'>;
type SendResult = CanopyInstructionResult<'core.chat.message.send'>;
type ScopeKey = { readonly projectId: string; readonly worktreeId: string };
/** A `core.chat.message.send` answer, as the internal send returns it. */
export type DaemonChatSendResult = SendResult;
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PersistedTab = ChatState['tabsFile']['tabs'][number];
type PersistedMessage = PersistedTab['messages'][number];
type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type ChatRuntime = ChatState['runtimeByChatId'][string];
type InputLedgerRow = NonNullable<
  Extract<PersistedTab['inputDelivery'], { rows: unknown }>
>['rows'][number];
type RetainedRequest = InputLedgerRow['payload'];

export interface DaemonChatMessagingModuleOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly getTurns: () => CoreChatTurnRuns | undefined;
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly now?: () => number;
  /**
   * The chat turn attempts (CAN-9909 8-C D2). Composed, a standard send
   * commits its message with a minted launch receipt and starts no turn;
   * `core.chat.turn.launch` claims it. Absent (production until D5a), the
   * send keeps its `applied` + `turnDispatch: 'failed'` end.
   */
  readonly turnAttempts?: DaemonChatTurnAttempts;
  /**
   * CAN-9909 D3 (AQ-6): puts a send queued behind a running turn into the
   * daemon queue's memory once its row committed.
   */
  readonly admitQueued?: (
    scope: ScopeKey,
    row: NonNullable<NonNullable<ChatRuntime>['queuedMessages']>[number],
  ) => void;
  /** The chat queue's admitted user sends, for row 34's `admittedSince`. */
  readonly admittedUserMessageIds?: (
    target: ScopeKey & { readonly chatId: string },
  ) => ReadonlySet<string> | undefined;
  /**
   * The chat host's command-key store shared with the lifecycle and queue
   * modules, so a command id reused across chat write instructions conflicts
   * instead of replaying another operation's receipt.
   */
  readonly commandFingerprints?: DaemonChatCommandFingerprints;
  /**
   * Wraps the module before it is served: the chat host passes the S27a
   * scope admission (`wrapChatModuleWithScopeAdmission`) here, as it does for
   * the lifecycle and queue modules. It wraps outside the shared command
   * keys, so a fenced scope's answer binds no command key, and an admitted
   * send is counted while it runs so a new fence waits for it to drain.
   */
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
  /**
   * CAN-10172: this daemon's live share comments. A standard send whose text
   * quotes one (Attach to prompt) is admitted only when the comment is in
   * this chat's own store; absent, such a send is refused.
   */
  readonly liveShareQuotes?: DaemonLiveShareQuotes;
  /**
   * CAN-9908: wraps the served module outermost, outside the scope
   * admission: the chat host passes the transient retries' person-send hold
   * (`withDaemonRetryUserSends`) here, so the hold is taken before the send
   * is admitted, released once it settles, and an accepted send ends the
   * chat's retry.
   */
  readonly holdUserSends?: (module: RuntimeModule) => RuntimeModule;
  /**
   * CAN-9908: receives the daemon-internal standard send (the transient
   * retries' {@link DaemonChatInternalSend}) once the module is composed.
   */
  readonly bindInternalSend?: (send: DaemonChatInternalSend) => void;
}

function admittedSinceChanged(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: CORE_CHAT_MESSAGE_ADMITTED_SINCE_CHANGED,
    message: 'The chat queue admitted other sends since they were read.',
    retry: { kind: 'never' },
  });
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

function invalid(message: string): CanopyOperationError {
  return canopyInvalidArgumentError(message);
}

/** An agent send to a chat whose turn runs, which this core never queues. */
function agentSendQueueUnserved(): CanopyOperationError {
  return unavailable(
    'agent_send_queue_unserved',
    'An agent send to a chat whose turn is running is not queued by this core yet.',
  );
}

/** An agent send from a caller that cannot prove it is the launching desktop. */
function agentSenderUnverifiable(): CanopyOperationError {
  return unavailable(
    'agent_sender_unverifiable',
    'An agent-sent message is accepted only from the desktop app that checks its sender.',
  );
}

/**
 * CAN-9908: a delegate's request to a chat whose turn runs. Main rechecks a
 * delegate's delivery against its live delegation just before the turn runs;
 * a queue drain here cannot, so such a request is never queued by this core.
 */
function delegateRequestQueueUnserved(): CanopyOperationError {
  return unavailable(
    'delegate_request_queue_unserved',
    "A delegate's request to a chat whose turn is running is not queued by this core yet.",
  );
}

/**
 * CAN-9908: main's own send's facts from a caller that is not the launching
 * desktop's proven peer: refused typed, never stripped or run without them.
 */
function hostSendUntrusted(): CanopyOperationError {
  return unavailable(
    'host_send_untrusted',
    'Only the desktop app can send this message on its own behalf.',
  );
}

type HostSend = NonNullable<SendParams['hostSend']>;

/** The stored-prompt facts a host send carries, as main's send stores them. */
function hostSendPromptFacts(hostSend: HostSend | undefined): {
  readonly autoResume?: HostSend['autoResume'];
  readonly agentSent?: HostSend['agentSent'];
  readonly watcherFired?: HostSend['watcherFired'];
  readonly initiationSource?: 'automation';
} {
  if (!hostSend) return {};
  return {
    ...(hostSend.autoResume && { autoResume: hostSend.autoResume }),
    ...(hostSend.agentSent && { agentSent: hostSend.agentSent }),
    ...(hostSend.watcherFired && { watcherFired: hostSend.watcherFired }),
    ...(hostSend.initiationSource && {
      initiationSource: hostSend.initiationSource,
    }),
  };
}

/** What a queued host send's row keeps for its drain, as main's queue row does. */
function hostSendQueueFacts(hostSend: HostSend | undefined): {
  readonly resumesInterruptedTurn?: true;
  readonly hiddenContext?: HostSend['hiddenContext'];
  readonly internalRow?: HostSend['internalRow'];
  readonly managedDelegationDeliveryId?: string;
} {
  if (!hostSend) return {};
  return {
    ...(hostSend.resumesInterruptedTurn && { resumesInterruptedTurn: true }),
    ...(hostSend.hiddenContext && { hiddenContext: hostSend.hiddenContext }),
    ...(hostSend.internalRow && { internalRow: hostSend.internalRow }),
    ...(hostSend.managedDelegationDeliveryId !== undefined && {
      managedDelegationDeliveryId: hostSend.managedDelegationDeliveryId,
    }),
  };
}

type AgentSend = NonNullable<SendParams['agentSend']>;

function pendingSenderFacts({
  hiddenContext,
  provenance,
}: AgentSend): NonNullable<StoredReceipt['agentSend']> {
  return { hiddenContext, provenance };
}

/** The display attribution must match the exact local sender main accepted. */
function readAgentSent(
  agentSend: AgentSend,
  messageId: string,
): ChatAgentSentInfo {
  const agentSent = parseChatAgentSentInfo(agentSend.agentSent);
  if (
    !agentSent ||
    !isChatTurnAgentSend(pendingSenderFacts(agentSend), messageId) ||
    stableStringify(agentSent.sender) !==
      stableStringify(agentSend.provenance.sender)
  )
    throw invalid(
      'An agent send must name the sender its provenance accepted.',
    );
  return agentSent;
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

/** Scope, confinement and storage failures as fixed-message typed errors. */
function translateMessagingStorageError(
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
      return new CanopyOperationError(
        candidate.code === 'worktree_unknown'
          ? {
              kind: 'not_found',
              message: 'Chat worktree scope was not found.',
              retry: { kind: 'never' },
            }
          : {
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

/** Electron main's first-message title: the first non-empty line, 40 chars. */
export function initialChatTitle(text: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  const title = firstLine ?? 'New chat';
  return (
    title.slice(0, TITLE_MAX_LENGTH) +
    (title.length > TITLE_MAX_LENGTH ? '...' : '')
  );
}

function hasPlaceholderChatTitle(title: string): boolean {
  const normalized = title.trim().toLowerCase();
  return normalized === '' || normalized === 'new chat';
}

type UserPromptSource = Pick<RetainedRequest, 'userMessageId' | 'text'> &
  Partial<
    Pick<
      RetainedRequest,
      | 'autoResume'
      | 'agentSent'
      | 'remoteInput'
      | 'fileReferences'
      | 'attachmentPaths'
      | 'attachmentPromptContexts'
      | 'inputMode'
      | 'initiationSource'
      | 'watcherFired'
      | 'contextProjectId'
    >
  >;

/** The one stored user prompt record, as Electron main's `buildUserMessage` writes it. */
function buildUserMessage(
  source: UserPromptSource,
  timestamp: number,
): PersistedMessage {
  const autoResume = readAutoResumeMetadata(source.autoResume);
  return {
    id: source.userMessageId,
    role: 'user',
    ...(autoResume ? { autoResume } : {}),
    userMessageSource: autoResume
      ? 'auto_resume'
      : chatAgentSent(source.agentSent)
        ? 'agent'
        : source.watcherFired
          ? 'watcher'
          : source.initiationSource === 'hook'
            ? 'hook'
            : 'human',
    ...(source.agentSent ? { agentSent: source.agentSent } : {}),
    ...(source.remoteInput === true ? { remoteInput: true } : {}),
    timestamp,
    blocks: [
      ...(source.fileReferences?.length
        ? [
            {
              type: 'file_references' as const,
              references: source.fileReferences,
            },
          ]
        : []),
      { type: 'text' as const, text: source.text },
    ],
    ...(source.attachmentPaths?.length
      ? { attachmentPaths: source.attachmentPaths }
      : {}),
    ...(source.attachmentPromptContexts?.length
      ? { attachmentPromptContexts: source.attachmentPromptContexts }
      : {}),
    ...(source.inputMode && !(autoResume && !autoResume.resendsUserMessage)
      ? { inputMode: source.inputMode }
      : {}),
    ...(source.watcherFired ? { watcherFired: source.watcherFired } : {}),
    ...(source.contextProjectId !== undefined
      ? { contextProjectId: source.contextProjectId }
      : {}),
  };
}

/**
 * The managed-terminal input the durable ledger retains for this message:
 * a native automation run's input, or an agent send's. Mirrors Electron
 * main's `retainedTerminalInput`; a public message id alone is no authority.
 */
function retainedTerminalRequest(
  tab: PersistedTab,
  userMessageId: string,
): RetainedRequest | undefined {
  if (!isInputLedger(tab.inputDelivery)) return undefined;
  const row = tab.inputDelivery.rows.find(
    (candidate) => candidate.id === userMessageId,
  );
  if (!row) return undefined;
  const attempt = row.attempts.find(
    (candidate) =>
      candidate.id === row.currentAttemptId &&
      candidate.generation === 'managed-terminal' &&
      candidate.withdrawnAt === undefined,
  );
  const request = attempt ? row.payload : undefined;
  if (!request || request.userMessageId !== row.id || request.chatId !== tab.id)
    return undefined;
  if (request.nativeAutomationRunInputId === request.userMessageId)
    return request;
  if (
    request.agentSent &&
    request.agentSenderProvenance?.acceptedInputId === row.id &&
    request.hiddenContext?.kind === 'agent-sender-context'
  )
    return request;
  return undefined;
}

function carriesAgentSenderMetadata(request: RetainedRequest): boolean {
  return (
    request.agentSent !== undefined ||
    request.agentSenderProvenance !== undefined ||
    request.hiddenContext !== undefined ||
    request.agentSendSetup !== undefined
  );
}

/**
 * A standard send's turn when no turn attempts are composed: handed to the
 * host's `CoreChatTurnRuns` without a launch, so every worker refuses the run
 * with `worker.agent.runLaunchUnavailable` and the ledger records it.
 * Resolves to the portable reason the turn did not start, or `null`.
 */
function dispatchUnattachedTurn(getTurns: () => CoreChatTurnRuns | undefined): {
  launch(request: {
    readonly scope: ScopeKey;
    readonly chatId: string;
    readonly messageId: string;
    readonly tab: PersistedTab;
    readonly context: CanopyHandlerContext;
  }): Promise<string | null>;
} {
  return {
    launch: async ({ scope, chatId, messageId, tab, context }) => {
      const turns = getTurns();
      if (!turns) return TURN_NOT_STARTED_REASON;
      const principal = context.caller.principalId;
      const run = await turns.begin(
        {
          params: {
            turnRunId: randomUUID(),
            scope: {
              workspaceId: scope.projectId,
              worktreeId: scope.worktreeId,
              chatId,
            },
            turnId: messageId,
            eventNamespace: 'initial',
            providerId: tab.providerType ?? 'unresolved',
            model: tab.model ?? null,
            materializationId: null,
          },
          origin: { kind: 'client', sourceId: principal },
          owner: { kind: 'principal', id: principal },
          transcript: () => Promise.resolve(),
        },
        { signal: context.signal, cancelledBy: principal },
      );
      const settled = await run.settled;
      if (settled.status === 'completed') return null;
      if (
        settled.status === 'failed' &&
        settled.error.code === 'worker.agent.runLaunchUnavailable'
      )
        return DAEMON_CHAT_TURN_LAUNCH_UNAVAILABLE_REASON;
      return TURN_NOT_STARTED_REASON;
    },
  };
}

/** The unaccepted `failed` end Electron main records for a send no provider accepted. */
export function failedSendMutations(
  tab: PersistedTab,
  runtime: ChatRuntime | undefined,
  messageId: string,
  reason: string,
  timestamp: number,
  /**
   * Z-AQ6: another run owns the chat's foreground, so the end is recorded
   * against this message only; the chat's status and active turn stay.
   */
  foregroundHeld = false,
): ChatMutation[] {
  const ended: ChatMutation[] = [
    {
      type: 'message.upserted',
      chatId: tab.id,
      afterMessageId: messageId,
      message: {
        id: `${messageId}-turn-timer`,
        role: 'system',
        timestamp,
        blocks: [
          { type: 'turn_timer', startedAt: timestamp, completedAt: timestamp },
        ],
      },
    },
    {
      type: 'tab.metadata_patched',
      tabId: tab.id,
      patch: {
        unacceptedTurnEnds: {
          ...tab.unacceptedTurnEnds,
          [messageId]: 'failed',
        },
        turnEnds: withTurnEnd(
          tab.turnEnds,
          messageId,
          'failed',
          timestamp,
          tab.trackedPlanImplementation?.userMessageId ??
            tab.lastAcceptedUserMessageId,
        ),
      },
    },
  ];
  if (foregroundHeld) return ended;
  return [
    ...ended,
    {
      type: 'runtime.patched',
      chatId: tab.id,
      runtime: {
        status: 'failed',
        queuedMessageIds: runtime?.queuedMessageIds ?? [],
        ...(runtime?.queuedMessages
          ? { queuedMessages: runtime.queuedMessages }
          : {}),
        ...(runtime?.turn !== undefined ? { turn: runtime.turn } : {}),
        activeTurn: { userMessageId: messageId, startedAt: timestamp },
        lastActivityAt: timestamp,
        error: {
          code: 'provider_error',
          message: reason,
          retryable: true,
          occurredAt: new Date(timestamp).toISOString(),
        },
      },
    },
  ];
}

/**
 * The turn attempts' unaccepted turn end (CAN-9909 8-C D5a, Ruling 16:34
 * Q5), as main records it: a refused claim ends `failed` (a failed send),
 * a Stop before hand-off ends `cancelled`.
 */
export function createDaemonChatTurnEnd(
  now: () => number = Date.now,
): DaemonChatTurnAttemptsOptions['endTurn'] {
  return (current, chatId, messageId, outcome, foregroundHeld) => {
    const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
    if (!tab) return [];
    if (outcome === 'cancelled')
      return [
        {
          type: 'tab.metadata_patched',
          tabId: tab.id,
          patch: {
            unacceptedTurnEnds: {
              ...tab.unacceptedTurnEnds,
              [messageId]: 'cancelled',
            },
          },
        },
      ];
    return failedSendMutations(
      tab,
      current.runtimeByChatId[chatId],
      messageId,
      DAEMON_CHAT_TURN_LAUNCH_UNAVAILABLE_REASON,
      now(),
      foregroundHeld,
    );
  };
}

/** Receipt reasons this module may echo; anything else is replaced. */
const PORTABLE_REASONS: ReadonlySet<string> = new Set([
  DAEMON_CHAT_TURN_LAUNCH_UNAVAILABLE_REASON,
  TURN_NOT_STARTED_REASON,
  REASON_CHAT_CHANGED,
  REASON_NOT_SAVED,
  REASON_READ_ONLY,
  REASON_KEY_REUSED,
]);

type StoredReceipt = NonNullable<
  Awaited<ReturnType<ChatStateV2Repository['getReceipt']>>
>;

/**
 * The sha256 binding of one send request: its operation name and canonical
 * params (everything but `_meta`). The in-memory key registry and every
 * durable receipt this module writes carry it.
 */
function sendRequestFingerprint(params: SendParams): string {
  // CAN-9908: the launch intent is the first press's, kept on its attempt; a
  // replay whose settings moved since is still this send (the launch answers
  // intent_changed), never another send under the same key.
  const { _meta: _ignored, launchIntent: _intent, ...canonical } = params;
  void _ignored;
  void _intent;
  return createHash('sha256')
    .update(stableStringify(['core.chat.message.send', canonical]) ?? 'null')
    .digest('hex');
}

/**
 * Whether a durable receipt is this exact send's: the same chat, message and
 * request binding. A receipt without a binding (written before the binding
 * was stored, or by main's send path) cannot prove its text or origin, so it
 * answers conflict rather than replaying as success.
 */
function isSendReceiptFor(
  stored: StoredReceipt,
  params: SendParams,
  fingerprint: string,
): boolean {
  return (
    stored.sendRequestFingerprint === fingerprint &&
    stored.createRequestFingerprint === undefined &&
    stored.queueRequestFingerprint === undefined &&
    stored.lifecycleRequestFingerprint === undefined &&
    stored.portalSend === undefined &&
    stored.messageId === params.messageId &&
    (stored.entityId === undefined || stored.entityId === params.chatId)
  );
}

interface CommandBinding {
  readonly fingerprint: string;
  holders: number;
  inFlight?: Promise<SendResult>;
  settled?: SendResult;
}

/**
 * CAN-9908: one daemon-internal standard send, the transient-retry
 * scheduler's. It is no wire operation and reaches no caller: it commits the
 * retry's message with a minted attempt that stores `launchIntent`, through
 * the same scope, ownership, storage and receipt checks as a peer's send,
 * and starts no turn (`DaemonChatTurnAttempts.launchRetry` does). It needs
 * composed turn attempts.
 */
export type DaemonChatInternalSend = (request: {
  readonly scope: ScopeKey;
  readonly chatId: string;
  readonly messageId: string;
  readonly commandId: string;
  readonly text: string;
  readonly retry: DaemonChatRetryProof;
}) => Promise<SendResult>;

/**
 * Registers `core.chat.message.send` on the daemon chat host over its
 * composed `ChatStateV2Repository` and `CoreChatTurnRuns`, and binds its
 * daemon-internal send (CAN-9908) through `bindInternalSend`.
 */
export function createDaemonChatMessagingModule(
  options: DaemonChatMessagingModuleOptions,
): RuntimeModule {
  const now = options.now ?? Date.now;
  const launchPort = dispatchUnattachedTurn(options.getTurns);
  const bindings = new Map<string, CommandBinding>();

  const requireDaemonWriter = (): void => {
    for (const namespace of MESSAGING_WRITE_NAMESPACES) {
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

  const requireRepository = (): ChatStateV2Repository => {
    const repository = options.getRepository();
    if (!repository) {
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The daemon chat messaging host is not ready.',
        retry: { kind: 'never' },
      });
    }
    return repository;
  };

  const confine = async (scope: ScopeKey): Promise<void> => {
    try {
      validateChatScopeIds(scope.projectId, scope.worktreeId);
    } catch {
      throw invalid('Invalid chat scope identifier.');
    }
    assertScopeServed(scope);
    try {
      await assertDerivedChatStorageConfined(options.dataRoot, {
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
      });
    } catch (error) {
      throw (
        translateMessagingStorageError(error) ??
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

  const receipt = (
    params: SendParams,
    revision: number,
    outcome: SendResult['outcome'],
    details: Partial<
      Pick<
        SendResult,
        | 'reason'
        | 'entityId'
        | 'messageId'
        | 'turnDispatch'
        | 'launchReceipt'
        | 'agentSendAcceptance'
      >
    > = {},
  ): SendResult => ({
    commandId: params.commandId,
    revision,
    outcome,
    ...details,
  });

  /** Row 34: the queue's admitted sends are still exactly those the caller read. */
  const admittedSinceHolds = (params: SendParams): boolean => {
    if (!params.admittedSince) return true;
    const admitted = options.admittedUserMessageIds?.({
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
      chatId: params.chatId,
    });
    const wanted = new Set(params.admittedSince.userMessageIds);
    return (
      admitted !== undefined &&
      admitted.size === wanted.size &&
      Array.from(wanted).every((id) => admitted.has(id))
    );
  };

  /** Refuses what this core does not serve, before any I/O. */
  const refuseUnserved = (params: SendParams): void => {
    // A cloud send's accepted-turn revision (CAN-6092); this core advertises none.
    if (params.revision !== undefined)
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Desktop chats do not serve this revision.',
        details: { unsupported: ['revision'], reason: 'unserved' },
        retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
      });
    // Uploads and composer settings stay with the trusted desktop binding.
    const cloud = (
      ['attachments', 'model', 'modelConfig', 'fileReferences'] as const
    ).filter((field) => params[field] !== undefined);
    if (cloud.length > 0)
      throw unavailable(
        'unserved',
        'These send fields are not available on this core.',
        { unsupported: cloud },
      );
    if (params.origin) return;
    // Tracked plans live in main's plan store; steering needs a live turn.
    const mainOnly = (
      [
        'trackedPlanImplementation',
        'planReviewApproval',
        'steerTurnId',
      ] as const
    ).filter((field) => params[field] !== undefined);
    if (mainOnly.length > 0)
      throw unavailable(
        'unserved',
        'These send fields are not available on this core.',
        { unsupported: mainOnly },
      );
    // SO-1: an agent send's settings, dispatch and setup hold are applied by
    // no daemon path yet, so they are refused rather than dropped.
    const agentUnserved = (
      ['turnOverride', 'automationDispatch', 'setup'] as const
    )
      .filter((field) => params.agentSend?.[field] !== undefined)
      .map((field) => `agentSend.${field}`);
    if (agentUnserved.length > 0)
      throw unavailable(
        'unserved',
        'These send fields are not available on this core.',
        { unsupported: agentUnserved },
      );
  };

  const once = async (
    params: SendParams,
    fingerprint: string,
    start: () => Promise<SendResult>,
  ): Promise<SendResult> => {
    const key = JSON.stringify([
      params.scope.workspaceId,
      params.scope.worktreeId,
      params.commandId,
    ]);
    let binding = bindings.get(key);
    if (binding && binding.fingerprint !== fingerprint) {
      throw new CanopyOperationError({
        kind: 'conflict',
        message: 'This idempotency key was used with other parameters.',
        retry: { kind: 'never' },
      });
    }
    const replay = (outcome: SendResult): SendResult =>
      outcome.outcome === 'applied'
        ? { ...outcome, outcome: 'already_applied' }
        : outcome;
    if (binding?.settled) return replay(binding.settled);
    if (binding?.inFlight) return replay(await binding.inFlight);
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
      // A conflict or an unsaved attempt wrote nothing; a retry may run again.
      if (
        outcome.outcome === 'conflict' ||
        (outcome.outcome === 'rejected' && outcome.reason === REASON_NOT_SAVED)
      )
        release();
      else held.settled = outcome;
      return outcome;
    } catch (error) {
      release();
      throw error;
    } finally {
      if (held.inFlight === attempt) delete held.inFlight;
    }
  };

  /** CAN-9908: a replay of a message a steer claimed spends no launch. */
  const withoutSteeredLaunch = async (
    params: SendParams,
    sent: SendResult,
  ): Promise<SendResult> => {
    const scope = {
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
    };
    // CAN-9909 SO-1: an agent send is never steered and its validated replay
    // (cached or durable) must return its original launch receipt directly,
    // without consulting live chat metadata.
    if (
      params.agentSend ||
      sent.outcome !== 'already_applied' ||
      retiredChatScopeReason(scope.projectId, scope.worktreeId) !== null
    )
      return sent;
    await confine(scope);
    // Metadata only (no transcript), open or archived: an archive keeps it.
    const { tabsFile, archivesFile } = await requireRepository()
      .getState(scope, { chatIds: [] })
      .catch((error: unknown) => {
        throw translateMessagingStorageError(error) ?? error;
      });
    const row = steerRow(
      [...tabsFile.tabs, ...archivesFile.archived.map(({ tab }) => tab)].find(
        ({ id }) => id === params.chatId,
      )?.inputDelivery,
      params.messageId,
    );
    if (!row) return sent;
    const { launchReceipt: _spent, ...steered } = sent;
    void _spent;
    // A refused steer delivered nothing; an unanswered one is unconfirmed.
    if (row.state === 'cancelled') return steered;
    if (row.state !== 'pending' && row.state !== 'picked-up')
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'A steer has not confirmed this message yet.',
        retry: { kind: 'never' },
      });
    return { ...steered, reason: CHAT_SEND_STEERED_REASON };
  };

  /** Replays a durable receipt (a restart, or a send main already committed). */
  const replayDurable = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    params: SendParams,
    fingerprint: string,
  ): Promise<SendResult | undefined> => {
    const stored = await repository.getReceipt(scope, params.commandId);
    if (!stored) return undefined;
    // One command id, one change: a receipt another chat write (create,
    // update, queue, a remote send) or a send with other params wrote under
    // this key is not this send's.
    if (!isSendReceiptFor(stored, params, fingerprint))
      return receipt(params, await repository.getRevision(scope), 'conflict', {
        reason: REASON_KEY_REUSED,
      });
    if (stored.retryAttempt !== undefined) return undefined;
    const reason =
      stored.reason !== undefined && PORTABLE_REASONS.has(stored.reason)
        ? stored.reason
        : stored.outcome === 'conflict'
          ? REASON_CHAT_CHANGED
          : stored.outcome === 'rejected'
            ? REASON_NOT_SAVED
            : undefined;
    const applied = stored.outcome === 'applied';
    let launchReceipt: DaemonChatTurnLaunchReceipt | undefined;
    if (params.agentSend) {
      // The command outlives its launch attempt. A newer generation cannot
      // substitute for the original, nor can incomplete evidence prove a send.
      const launch = CoreChatTurnLaunchReceiptSchema.safeParse(
        stored.launchReceipt,
      );
      const acceptance = CoreChatAgentSendAcceptanceSchema.safeParse(
        stored.agentSendAcceptance,
      );
      if (
        !applied ||
        !launch.success ||
        !acceptance.success ||
        acceptance.data.disposition !== 'started' ||
        acceptance.data.acceptedInputId !== params.messageId ||
        acceptance.data.queuedMessageId !== undefined ||
        stored.reason !== undefined ||
        !isChatTurnAgentSend(stored.agentSend, params.messageId) ||
        stableStringify(stored.agentSend) !==
          stableStringify(pendingSenderFacts(params.agentSend))
      )
        return receipt(params, stored.revision, 'conflict', {
          reason: REASON_KEY_REUSED,
        });
      launchReceipt = launch.data;
    } else if (applied && reason === undefined && options.turnAttempts) {
      launchReceipt = await readChatTurnLaunchReceipt(
        repository,
        scope,
        params.chatId,
        params.messageId,
      );
    }
    return receipt(
      params,
      stored.revision,
      applied ? 'already_applied' : stored.outcome,
      {
        ...(launchReceipt && { launchReceipt }),
        ...(params.agentSend &&
          stored.agentSendAcceptance && {
            agentSendAcceptance: stored.agentSendAcceptance,
          }),
        ...(stored.entityId !== undefined && { entityId: stored.entityId }),
        ...(stored.messageId !== undefined && { messageId: stored.messageId }),
        ...(reason !== undefined && { reason }),
        // Only this module stores an applied receipt with a reason: the turn
        // of that send never started.
        ...(applied && reason !== undefined && { turnDispatch: 'failed' }),
      },
    );
  };

  const commitTerminalInitialPrompt = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    params: SendParams & {
      origin: NonNullable<SendParams['origin']>;
    },
    fingerprint: string,
  ): Promise<SendResult> => {
    const turnTimerMessageId = params.origin.turnTimerMessageId;
    const snapshot = await repository.getState(scope, {
      chatIds: [params.chatId],
    });
    const snapshotTab = snapshot.tabsFile.tabs.find(
      (tab) => tab.id === params.chatId,
    );
    const trusted = snapshotTab
      ? retainedTerminalRequest(snapshotTab, params.messageId)
      : undefined;
    if (trusted && carriesAgentSenderMetadata(trusted))
      throw unavailable(
        'agent_sender_unverifiable',
        'An agent-sent terminal prompt is checked against its sender only by the desktop app.',
      );
    const timestamp = now();
    const title = initialChatTitle(params.text);
    let precommit: 'not_found' | 'already_applied' | 'rejected' | undefined;
    const commit = await repository.transactWith(
      scope,
      (current, _revision, transaction) => {
        const tab = current.tabsFile.tabs.find(
          (candidate) => candidate.id === params.chatId,
        );
        if (!tab || tab.kind === 'file') {
          precommit = 'not_found';
          return [];
        }
        if (tab.readOnly) {
          precommit = 'rejected';
          return [];
        }
        if (tab.messages.some(({ id }) => id === params.messageId)) {
          precommit = 'already_applied';
          return [];
        }
        if (
          transaction.hasRemovedMessage(params.messageId) ||
          transaction.hasRemovedMessage(turnTimerMessageId)
        ) {
          precommit = 'not_found';
          return [];
        }
        const mutations: ChatMutation[] = [];
        if (
          tab.messages.length === 0 &&
          hasPlaceholderChatTitle(tab.title) &&
          tab.title !== title
        ) {
          mutations.push({
            type: 'tab.created',
            tab: {
              ...tab,
              title,
              automaticTitleState:
                tab.automaticTitleState === 'closed' ? 'closed' : 'pending',
            },
          });
        }
        mutations.push(
          {
            type: 'message.upserted',
            chatId: tab.id,
            message: buildUserMessage(
              trusted ?? { userMessageId: params.messageId, text: params.text },
              timestamp,
            ),
          },
          {
            type: 'message.upserted',
            chatId: tab.id,
            message: {
              id: turnTimerMessageId,
              role: 'system',
              timestamp,
              blocks: [
                { type: 'turn_timer', startedAt: timestamp, completedAt: null },
              ],
            },
          },
        );
        return mutations;
      },
      {
        source: 'terminal',
        mutationId: params.commandId,
        commandResult: {
          commandId: params.commandId,
          outcome: 'applied',
          entityId: params.chatId,
          messageId: params.messageId,
          sendRequestFingerprint: fingerprint,
        },
        chatIds: [params.chatId],
      },
    );
    const ids = { entityId: params.chatId, messageId: params.messageId };
    if (precommit === 'rejected')
      return receipt(params, commit.revision, 'rejected', {
        ...ids,
        reason: REASON_READ_ONLY,
      });
    if (precommit) return receipt(params, commit.revision, precommit, ids);
    if (!commit.applied) {
      const replayed = await replayDurable(
        repository,
        scope,
        params,
        fingerprint,
      );
      if (replayed) return replayed;
    }
    return receipt(
      params,
      commit.revision,
      commit.applied ? 'applied' : 'already_applied',
      ids,
    );
  };

  const sendStandard = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    params: SendParams,
    fingerprint: string,
    context: CanopyHandlerContext | undefined,
    retry?: DaemonChatRetryProof,
  ): Promise<SendResult> => {
    const ids = { entityId: params.chatId, messageId: params.messageId };
    const state = await repository.getState(scope, {
      chatIds: [params.chatId],
      // Anchor the incoming message id against the full transcript log so a
      // committed message older than the loaded page is still detected.
      messageAnchor: { messageId: params.messageId },
    });
    const tab = state.tabsFile.tabs.find(
      (candidate) => candidate.id === params.chatId,
    );
    if (!tab || tab.kind === 'file')
      return receipt(
        params,
        await repository.getRevision(scope),
        'not_found',
        ids,
      );
    if (tab.readOnly)
      return receipt(params, await repository.getRevision(scope), 'rejected', {
        ...ids,
        reason: REASON_READ_ONLY,
      });
    const runtime = state.runtimeByChatId[params.chatId];
    const hasQueuedMessage = (runtime?.queuedMessages ?? []).some(
      ({ request }) => request.userMessageId === params.messageId,
    );
    if (
      tab.messages.some(({ id }) => id === params.messageId) ||
      steerRow(tab.inputDelivery, params.messageId) ||
      hasQueuedMessage
    )
      return receipt(
        params,
        await repository.getRevision(scope),
        params.agentSend ? 'conflict' : 'already_applied',
        ids,
      );
    // CAN-10172: an attached live share message must be this chat's own,
    // checked here before anything is written; the launch resolves it by id.
    await assertSendLiveShareQuote(options.liveShareQuotes, {
      scope,
      chatId: params.chatId,
      text: params.text,
    });
    const attempts = options.turnAttempts;
    // SO-1: an agent send's turn starts only from core.chat.turn.launch, which
    // the desktop that checks its sender calls; never from a hand-off here.
    const agentSent = params.agentSend
      ? readAgentSent(params.agentSend, params.messageId)
      : undefined;
    if (agentSent && !attempts)
      throw unavailable(
        'execution_uncomposed',
        'An agent send needs turn launches, which are not composed on this daemon.',
      );
    const attemptKey = {
      scope,
      chatId: params.chatId,
      messageId: params.messageId,
      eventNamespace: 'initial',
      admissionGeneration: 1,
    };
    // SO-1: a turn holding the chat's live foreground in the canonical
    // ownership makes it busy even while the runtime projection still reads
    // idle; unknown ownership never certifies it free.
    if (
      agentSent &&
      attempts &&
      (!(await attempts.foregroundKnown(attemptKey)) ||
        !attempts.foregroundFree(attemptKey))
    )
      throw agentSendQueueUnserved();
    // CAN-9908: a delegate's request likewise starts only on a free chat; a
    // parked one would launch from a drain with no delivery recheck.
    const delegateRequest =
      params.hostSend?.agentSent !== undefined ||
      params.hostSend?.managedDelegationDeliveryId !== undefined;
    if (
      delegateRequest &&
      attempts &&
      (!(await attempts.foregroundKnown(attemptKey)) ||
        !attempts.foregroundFree(attemptKey))
    )
      throw delegateRequestQueueUnserved();
    // A retry never carries delegate input: only sendInternal passes a retry
    // proof, and it builds params with no hostSend, so the delegate guard
    // above never sees a retry. Keep that split if either caller changes.
    if (retry && !(await attempts?.foregroundKnown(attemptKey)))
      return receipt(params, await repository.getRevision(scope), 'conflict', {
        reason: REASON_CHAT_CHANGED,
      });
    if (!attempts && runtime && UNFINISHED_RUNTIME_STATUSES.has(runtime.status))
      throw unavailable(
        'execution_uncomposed',
        'Sending while a turn runs requires live turn execution, which is not composed on this daemon.',
      );
    // CAN-10760: read here, because the commit below can't wait for it. A
    // retry takes the failed attempt's owner in the commit instead.
    const ownerNow = retry
      ? undefined
      : await attempts?.ownerAtSend?.(scope.projectId);
    if (!admittedSinceHolds(params)) throw admittedSinceChanged();
    // With turn attempts composed (CAN-9909 8-C D2) the send commits its
    // message with a minted launch receipt and core.chat.turn.launch starts
    // the turn. Without them the hand-off runs before the single admission
    // commit: the turn's outcome is known before anything is written, so the
    // message and its end land together or not at all.
    let queuedRow:
      | NonNullable<NonNullable<ChatRuntime>['queuedMessages']>[number]
      | undefined;
    let launchReceipt: DaemonChatTurnLaunchReceipt | undefined;
    // CAN-9908: an internal send (no caller) never starts an unattached turn.
    if (!attempts && !context)
      throw unavailable(
        'execution_uncomposed',
        'An internal send needs turn launches, which are not composed on this daemon.',
      );
    const reason =
      attempts || !context
        ? undefined
        : await launchPort.launch({
            scope,
            chatId: params.chatId,
            messageId: params.messageId,
            tab,
            context,
          });
    if (reason === null)
      throw new CanopyOperationError({
        kind: 'internal',
        message: 'A turn started without its admitted message.',
        retry: { kind: 'never' },
      });
    const timestamp = now();
    const title = initialChatTitle(params.text);
    const agentSendAcceptance = agentSent
      ? {
          acceptedInputId: params.messageId,
          disposition: 'started' as const,
          acceptedAt: new Date(timestamp).toISOString(),
        }
      : undefined;
    const commandResult: Omit<StoredReceipt, 'revision'> = {
      commandId: params.commandId,
      outcome: 'applied',
      ...ids,
      ...(reason !== undefined && { reason }),
      ...(agentSendAcceptance && { agentSendAcceptance }),
      sendRequestFingerprint: fingerprint,
    };
    let precommit:
      | 'not_found'
      | 'already_applied'
      | 'rejected'
      | 'conflict'
      | 'admitted_since'
      | 'agent_queued'
      | 'delegate_queued'
      | undefined;
    const commit = await repository.transactWith(
      scope,
      (current, _revision, transaction) => {
        if (!admittedSinceHolds(params)) {
          precommit = 'admitted_since';
          return [];
        }
        const latest = current.tabsFile.tabs.find(
          (candidate) => candidate.id === params.chatId,
        );
        if (!latest || latest.kind === 'file') {
          precommit = 'not_found';
          return [];
        }
        if (latest.readOnly) {
          precommit = 'rejected';
          return [];
        }
        const latestRuntime = current.runtimeByChatId[params.chatId];
        const latestHasQueuedMessage = (
          latestRuntime?.queuedMessages ?? []
        ).some(({ request }) => request.userMessageId === params.messageId);
        if (
          latest.messages.some(({ id }) => id === params.messageId) ||
          // CAN-9908: a message a steer claimed mints no launch of its own.
          steerRow(latest.inputDelivery, params.messageId) ||
          // CAN-9909 SO-1: a durable queued row (including on an idle chat
          // before the queue drains) owns its userMessageId.
          latestHasQueuedMessage
        ) {
          precommit = agentSent ? 'conflict' : 'already_applied';
          return [];
        }
        if (transaction.hasRemovedMessage(params.messageId)) {
          precommit = 'not_found';
          return [];
        }
        // Automatic retries never enter the ordinary queue. Refuse before
        // minting a receipt or appending the message, under the writer lock.
        if (
          retry &&
          (!attempts?.foregroundFree(attemptKey) ||
            !retryStillOwnsChat(
              current,
              transaction.turnLaunchAttempts,
              params.chatId,
              retry.messageId,
              retry,
            ))
        ) {
          precommit = 'conflict';
          return [];
        }
        // SO-1: rechecked with the commit, against the live foreground too.
        if (agentSent && !attempts?.foregroundFree(attemptKey)) {
          precommit = 'agent_queued';
          return [];
        }
        if (
          delegateRequest &&
          attempts &&
          !attempts.foregroundFree(attemptKey)
        ) {
          precommit = 'delegate_queued';
          return [];
        }
        // A turn started meanwhile: this send would now queue behind it.
        if (
          latestRuntime &&
          UNFINISHED_RUNTIME_STATUSES.has(latestRuntime.status)
        ) {
          if (!attempts || retry) {
            precommit = 'conflict';
            return [];
          }
          // SO-1: a queue drain would launch it with no sender check.
          if (agentSent) {
            precommit = 'agent_queued';
            return [];
          }
          // CAN-9908: nor a delegate's request: main rechecks its delivery
          // against the live delegation before it runs, and a drain cannot.
          if (delegateRequest) {
            precommit = 'delegate_queued';
            return [];
          }
          // AQ-6: queue behind it, with its attempt bound to the row.
          const rows = latestRuntime.queuedMessages ?? [];
          queuedRow = {
            id: randomUUID(),
            request: {
              projectId: scope.projectId,
              worktreeId: scope.worktreeId,
              chatId: params.chatId,
              userMessageId: params.messageId,
              text: params.text,
              ...(params.initiationSource === 'hook' && {
                initiationSource: 'hook' as const,
              }),
              ...hostSendPromptFacts(params.hostSend),
              ...hostSendQueueFacts(params.hostSend),
            },
            origin: 'desktop',
            enqueuedAtMs: timestamp,
          };
          launchReceipt = attempts.mint(transaction, {
            key: {
              scope,
              chatId: params.chatId,
              messageId: params.messageId,
              eventNamespace: 'initial',
              admissionGeneration: 1,
            },
            queueEntryId: queuedRow.id,
            ...(params.launchIntent && { intent: params.launchIntent }),
            ...(params.hostSend?.hiddenContext && {
              hiddenContext: params.hostSend.hiddenContext,
            }),
            ...(ownerNow && { sentOwner: ownerNow }),
          });
          return [
            {
              type: 'runtime.patched',
              chatId: params.chatId,
              runtime: {
                ...latestRuntime,
                queuedMessageIds: [
                  ...latestRuntime.queuedMessageIds,
                  queuedRow.id,
                ],
                queuedMessages: [...rows, queuedRow],
              },
            },
          ];
        }
        const mutations: ChatMutation[] = [];
        if (
          latest.messages.length === 0 &&
          hasPlaceholderChatTitle(latest.title) &&
          latest.title !== title
        ) {
          mutations.push({
            type: 'tab.created',
            tab: {
              ...latest,
              title,
              automaticTitleState:
                latest.automaticTitleState === 'closed' ? 'closed' : 'pending',
            },
          });
        }
        mutations.push(
          {
            type: 'message.upserted',
            chatId: latest.id,
            message: buildUserMessage(
              {
                userMessageId: params.messageId,
                text: params.text,
                ...(agentSent && { agentSent }),
                ...(params.initiationSource === 'hook' && {
                  initiationSource: 'hook' as const,
                }),
                ...hostSendPromptFacts(params.hostSend),
              },
              timestamp,
            ),
          },
          ...(reason === undefined
            ? []
            : failedSendMutations(
                latest,
                latestRuntime,
                params.messageId,
                reason,
                timestamp,
              )),
        );
        const agentSend =
          params.agentSend && pendingSenderFacts(params.agentSend);
        // CAN-9908: a retry is still the failed message's work, whoever owns
        // the workspace now. An owner that was not known stays unknown, and
        // `daemon` custody refuses that launch.
        const sentOwner = retry
          ? transaction.turnLaunchAttempts?.forMessage(
              params.chatId,
              retry.messageId,
            )?.sentOwner
          : ownerNow;
        launchReceipt = attempts?.mint(transaction, {
          key: attemptKey,
          ...(params.launchIntent && { intent: params.launchIntent }),
          ...(agentSend && { agentSend }),
          ...(params.hostSend?.hiddenContext && {
            hiddenContext: params.hostSend.hiddenContext,
          }),
          ...(sentOwner && { sentOwner }),
        });
        // The repository snapshots commandResult after this callback, in the
        // same commit as the message and attempt. Never expose the facts on the wire.
        if (agentSend && launchReceipt) {
          commandResult.agentSend = agentSend;
          commandResult.launchReceipt = launchReceipt;
        }
        return mutations;
      },
      {
        // CAN-9908: the daemon's own transient retry is no person's send.
        source: retry ? 'automation' : 'renderer-command',
        mutationId: params.commandId,
        commandResult,
        chatIds: [params.chatId],
        // Re-anchor inside the serialized admission transaction so an older
        // committed row outside the bounded page cannot be overwritten.
        messageAnchor: { messageId: params.messageId },
      },
    );
    if (precommit === 'admitted_since') throw admittedSinceChanged();
    if (precommit === 'agent_queued') throw agentSendQueueUnserved();
    if (precommit === 'delegate_queued') throw delegateRequestQueueUnserved();
    if (precommit === 'rejected')
      return receipt(params, commit.revision, 'rejected', {
        ...ids,
        reason: REASON_READ_ONLY,
      });
    if (precommit === 'conflict')
      return receipt(params, commit.revision, 'conflict', {
        reason: REASON_CHAT_CHANGED,
      });
    if (precommit) return receipt(params, commit.revision, precommit, ids);
    if (commit.applied && queuedRow) options.admitQueued?.(scope, queuedRow);
    // Another write committed under this key meanwhile: its receipt answers.
    if (!commit.applied) {
      const replayed = await replayDurable(
        repository,
        scope,
        params,
        fingerprint,
      );
      if (replayed) return replayed;
      // The mutation id can outlive its command receipt.
      if (agentSent) return receipt(params, commit.revision, 'conflict', ids);
    }
    return receipt(
      params,
      commit.revision,
      commit.applied ? 'applied' : 'already_applied',
      {
        ...ids,
        ...(reason !== undefined && { turnDispatch: 'failed', reason }),
        ...(launchReceipt && { launchReceipt }),
        ...(agentSendAcceptance && { agentSendAcceptance }),
      },
    );
  };

  const execute = async (
    params: SendParams,
    fingerprint: string,
    context: CanopyHandlerContext | undefined,
    retry?: DaemonChatRetryProof,
  ): Promise<SendResult> => {
    const scope: ScopeKey = {
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
    };
    // A retired scope takes nothing new, refused before any read (as main).
    const retired = retiredChatScopeReason(scope.projectId, scope.worktreeId);
    if (retired !== null)
      return receipt(params, 0, 'rejected', { reason: retired });
    await confine(scope);
    const repository = requireRepository();
    try {
      const replayed = await replayDurable(
        repository,
        scope,
        params,
        fingerprint,
      );
      if (replayed) return replayed;
      if (params.expectedRevision !== undefined)
        await repository.assertExpectedRevision(scope, params.expectedRevision);
      return params.origin
        ? await commitTerminalInitialPrompt(
            repository,
            scope,
            {
              ...params,
              origin: params.origin,
            },
            fingerprint,
          )
        : await sendStandard(
            repository,
            scope,
            params,
            fingerprint,
            context,
            retry,
          );
    } catch (error) {
      if (error instanceof ChatStateRevisionConflictError) {
        const revision = await repository.getRevision(scope).catch(() => 0);
        return receipt(params, revision, 'conflict', {
          reason: REASON_CHAT_CHANGED,
        });
      }
      const typed = translateMessagingStorageError(error);
      if (typed) throw typed;
      const revision = await repository.getRevision(scope).catch(() => 0);
      return receipt(params, revision, 'rejected', {
        reason: REASON_NOT_SAVED,
      });
    }
  };

  const module = defineRuntimeModule({
    name: DAEMON_CHAT_MESSAGING_MODULE,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.chat.message.send':
          CORE_INSTRUCTION_DEFINITIONS['core.chat.message.send'],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.chat.message.send': async (
          params,
          context,
        ): Promise<SendResult> => {
          requireDaemonWriter();
          if (
            params._meta.idempotencyKey !== params.commandId ||
            (context.metadata.idempotencyKey !== undefined &&
              context.metadata.idempotencyKey !== params.commandId)
          ) {
            throw invalid('Chat command id must match the idempotency key.');
          }
          // SO-1: agent-sender facts only from the launching desktop's proven
          // peer, before anything else is read; then they must name the sender
          // main's provenance accepted.
          if (
            params.agentSend &&
            !context.caller.grants.includes(DAEMON_CHAT_AGENT_SEND_GRANT)
          )
            throw agentSenderUnverifiable();
          // CAN-9908: main's own send's facts, from its proven peer only.
          if (
            params.hostSend &&
            !context.caller.grants.includes(DAEMON_CHAT_AGENT_SEND_GRANT)
          )
            throw hostSendUntrusted();
          refuseUnserved(params);
          if (params.agentSend)
            readAgentSent(params.agentSend, params.messageId);
          // L2-1': a stored launch intent launches later with no press, so
          // only the proven desktop peer (core.chat.write) may store one.
          if (
            params.launchIntent &&
            !context.caller.grants.includes('core.chat.write')
          )
            throw chatTurnLaunchRefused('peer_required');
          readId(params.commandId, 'commandId');
          readId(params.chatId, 'chatId');
          readId(params.messageId, 'messageId');
          if (params.text.length > MAX_TEXT_LENGTH)
            throw invalid('text must be a bounded string.');
          if (params.origin)
            readId(params.origin.turnTimerMessageId, 'turnTimerMessageId');
          const fingerprint = sendRequestFingerprint(params);
          const sent = await once(params, fingerprint, () =>
            execute(params, fingerprint, context),
          );
          return params.agentSend ? sent : withoutSteeredLaunch(params, sent);
        },
      },
      streams: {},
    },
  });
  const keyed = options.commandFingerprints
    ? wrapChatModuleWithSharedCommandFingerprints(
        module,
        options.commandFingerprints,
      )
    : module;
  const sendInternal: DaemonChatInternalSend = async (request) => {
    requireDaemonWriter();
    if (!options.turnAttempts)
      throw unavailable(
        'execution_uncomposed',
        'An internal send needs turn launches, which are not composed on this daemon.',
      );
    const params: SendParams = {
      scope: {
        workspaceId: request.scope.projectId,
        worktreeId: request.scope.worktreeId,
      },
      chatId: request.chatId,
      commandId: request.commandId,
      messageId: request.messageId,
      text: request.text,
      launchIntent: request.retry.intent,
      _meta: { idempotencyKey: request.commandId },
    };
    readId(params.commandId, 'commandId');
    readId(params.chatId, 'chatId');
    readId(params.messageId, 'messageId');
    if (params.text.length > MAX_TEXT_LENGTH)
      throw invalid('text must be a bounded string.');
    const fingerprint = sendRequestFingerprint(params);
    return once(params, fingerprint, () =>
      execute(params, fingerprint, undefined, request.retry),
    );
  };
  options.bindInternalSend?.(sendInternal);
  const served = refuseUnprovenAgentSends(
    options.admit ? options.admit(keyed) : keyed,
  );
  return options.holdUserSends ? options.holdUserSends(served) : served;
}

/**
 * CAN-9909 SO-1: the agent-sender gate, outermost. The runtime first checks
 * the operation's own grant (`core.chat.write`, held by Electron main's proven
 * peer and renderer relay callers; direct daemon window sessions lack it and
 * fail at that operation gate with `permission_denied`); then a send naming
 * `agentSend` without `core.chat.agentSend` is refused here, before scope
 * admission and its fences or the shared command-key lookup read or claim
 * anything. The handler checks it again.
 */
function refuseUnprovenAgentSends(module: RuntimeModule): RuntimeModule {
  const send = module.handlers.instructions['core.chat.message.send'];
  if (!send) return module;
  return {
    ...module,
    handlers: {
      ...module.handlers,
      instructions: {
        ...module.handlers.instructions,
        'core.chat.message.send': async (
          params: unknown,
          context: CanopyHandlerContext,
        ): Promise<unknown> => {
          if (
            typeof params === 'object' &&
            params !== null &&
            'agentSend' in params &&
            params.agentSend !== undefined &&
            !context.caller.grants.includes(DAEMON_CHAT_AGENT_SEND_GRANT)
          )
            throw agentSenderUnverifiable();
          // CAN-9908: main's own send's facts, even malformed, from any
          // caller but the proven peer, before the schema reads them.
          if (
            typeof params === 'object' &&
            params !== null &&
            'hostSend' in params &&
            params.hostSend !== undefined &&
            !context.caller.grants.includes(DAEMON_CHAT_AGENT_SEND_GRANT)
          )
            throw hostSendUntrusted();
          return await send(params, context);
        },
      },
    },
  };
}
