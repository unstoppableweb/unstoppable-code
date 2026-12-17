import {
  parseAuthorityQualifiedId,
  qualifyId,
} from '@canopy/protocol/authority-qualified-id';
import {
  isHostedAnswers,
  isHostedId,
  isHostedPluginSelections,
} from '@canopy/protocol/remote-control/channels';
import {
  isDeliveryEditToken,
  isQueuedMessageSteerRefusal,
  type RemoteControlChatTabPluginSelections,
  type SendWhileRunning,
} from '@canopy/protocol/remote-control/shell';
import {
  CardStateV2Schema,
  type CardStateV2,
  type ChatPlanReviewApproval,
} from '@canopy/protocol/canopy-core';
import type { CodexSpeed } from '@canopy/protocol/automations';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import {
  readAntigravityVerification,
  readSessionResumeFailure,
} from '@canopy/protocol/session-recovery';
import {
  isAuthDependencyFailureShape,
  readCodexAccountModelAccessFailure,
  type AuthDependencyFailure,
  type AuthRecoveryMethod,
} from '@canopy/protocol/auth-recovery';
import { isClaudeAiCreditsFallbackErrorCode } from '@canopy/protocol/llm-gateway';
import { approvalSafetyDeniedInfoSchema } from '@canopy/protocol/approvals';
import {
  delegationBlockId,
  isClaudeModsSkippedBlock,
} from '@canopy/agent-transcript';
import { projectRemoteControlDelegationPart } from '@canopy/agent-transcript/remote-control/delegation-wire-projection';
import {
  isAgentDelegationCardData,
  type AgentDelegationCardData,
} from '@canopy/protocol/delegation';
import { isPersistedToolOutputReference } from '@canopy/agent-transcript/transcript-storage';
import { CoreChatVisualReferenceSchema } from '@canopy/protocol/canopy-core/core';
import { serializeAgentArtifactReceipts } from '@canopy/protocol/agent-artifacts';
import {
  isWorkflowLaunchReceipt,
  parseWorkflowReceipt,
} from '@canopy/desktop-shared/lib/workflow-receipt';
import {
  isHostOnlyInputRequest,
  isInputLedger,
  type InputLedger,
} from '@canopy/desktop-shared/chat-input-delivery';
import { isInternalChatRequest } from '@canopy/desktop-shared/lib/internal-chat-row';
import type {
  ApprovalAutoResolvedEvent,
  ApprovalFileChange,
  ApprovalPromptDecision,
  ApprovalRequestDetails,
  ApprovalRequestEvent,
  ApprovalRuleTarget,
  ArchivedChatSummary,
  ChatActiveSessionInfo,
  ChatActiveSessions,
  ChatCommandEnvelope,
  ChatCommandResult,
  ChatEvent,
  ChatQueueUpdatedEvent,
  ChatRuntimeState,
  ChatSendMessageRequest,
  ChatSendMessageResult,
  ChatStateChange,
  ChatStateChangedEvent,
  ChatStateSnapshot,
  ChatTabMetadataPatch,
  ChatTabsFile,
  ChatTranscriptPageRequest,
  HostQueuedMessageView,
  McpQuestionAnswer,
  PersistedChatMessage,
  PersistedChatTab,
  PersistedHostQueuedMessage,
  ChatApi,
  PersistedPendingApproval,
  PersistedPendingQuestion,
} from '@canopy/desktop-shared/types';

type SecretInputApprovalPrompt = NonNullable<
  ApprovalRequestEvent['secretInput']
>;
type TranscriptDescriptor = NonNullable<PersistedChatTab['transcript']>;
type TodoItem = NonNullable<TranscriptDescriptor['todos']>[number];
type TranscriptPage = Awaited<ReturnType<ChatApi['getTranscriptPage']>>;
import { pairedComputerAddress } from '@/stores/remoteControlStore';

export interface PairedDeviceProject {
  readonly deviceId: string;
  readonly projectId: string;
}

export interface PairedDeviceScope extends PairedDeviceProject {
  readonly worktreeId: string;
}

export interface PairedDeviceTarget extends PairedDeviceScope {
  readonly chatId: string;
}

export type PairedSendCommandEnvelope = ChatCommandEnvelope<{
  type: 'chat.send_message';
  chatId: string;
  userMessageId: string;
  text: string;
  sendWhileRunning?: 'steer';
  steerTurnId?: string;
}>;

export interface PairedExactCancelRequest {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly expectedUserMessageId: string;
}

/** The acknowledgements a window sends for a chat it showed (CAN-7866). */
export type PairedReadStateCommandType =
  | 'chat.mark_read'
  | 'chat.dismiss_attention';

export type PairedReadStateCommandEnvelope = ChatCommandEnvelope<{
  type: PairedReadStateCommandType;
  chatId: string;
  attentionVersion: number;
  transcriptRevision: number;
}>;

/** A paired chat's Mark as unread, the person's own mark (CAN-8515). */
export type PairedMarkUnreadCommandEnvelope = ChatCommandEnvelope<{
  type: 'chat.mark_unread';
  chatId: string;
  manual: true;
}>;

/**
 * A new chat on the paired computer (CAN-8567): only its id, so that
 * computer gives it its own defaults, as for a chat started there.
 */
export type PairedCreateChatCommandEnvelope = ChatCommandEnvelope<{
  type: 'chat.create_tab';
  tabId: string;
}>;

const MAX_ONE_WINDOW_SEND_TEXT_LENGTH = 200_000;

/** A revision from the other computer: a whole number, never negative. */
function isPairedRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Typed refusal matching `isCapabilityUnavailable`: the paired-computer
 * one-window boundary does not serve this member yet.
 */
export function pairedComputerUnavailable(
  member: string,
): Error & { readonly code: 'capability_unavailable' } {
  return Object.assign(
    new Error(`${member} isn't available for paired computer chats yet.`),
    { code: 'capability_unavailable' as const },
  );
}

/**
 * Qualifies a plain local ID arriving from `deviceId`. Rejects any value that
 * is already authority-qualified so a paired computer can never inject IDs
 * targeting another computer or authority.
 */
export function qualifyPairedId(deviceId: string, localId: string): string {
  if (localId === '') return '';
  if (parseAuthorityQualifiedId(localId) !== null) {
    throw new Error('Paired computer returned an authority-qualified id.');
  }
  return qualifyId({ kind: 'paired-computer', deviceId }, localId);
}

function qualifyPairedTimerPauseOwnerId(
  deviceId: string,
  ownerId: string,
): string {
  if (ownerId.startsWith('question:')) {
    return `question:${qualifyPairedId(deviceId, ownerId.slice('question:'.length))}`;
  }
  if (ownerId.startsWith('approval:')) {
    return `approval:${qualifyPairedId(deviceId, ownerId.slice('approval:'.length))}`;
  }
  return qualifyPairedId(deviceId, ownerId);
}

export function parsePairedDeviceProject(
  projectId: string,
): PairedDeviceProject {
  const project = pairedComputerAddress(projectId);
  if (project === null) {
    throw new Error('Expected a paired-computer project id.');
  }
  return { deviceId: project.deviceId, projectId: project.localId };
}

export function parsePairedDeviceScope(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): PairedDeviceScope {
  const project = pairedComputerAddress(scope.projectId);
  const worktree = pairedComputerAddress(scope.worktreeId);
  if (
    project === null ||
    worktree === null ||
    project.deviceId !== worktree.deviceId
  ) {
    throw new Error('Expected paired-computer scope ids for the same device.');
  }
  return {
    deviceId: project.deviceId,
    projectId: project.localId,
    worktreeId: worktree.localId,
  };
}

export function parsePairedDeviceTarget(target: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): PairedDeviceTarget {
  const scope = parsePairedDeviceScope(target);
  const chat = pairedComputerAddress(target.chatId);
  if (chat === null || chat.deviceId !== scope.deviceId) {
    throw new Error('Expected a paired-computer chat id for the same device.');
  }
  return { ...scope, chatId: chat.localId };
}

const PAIRED_WORKFLOW_RECEIPT_PLACEHOLDER = 'Workflow ran on paired computer.';
const PAIRED_UNSUPPORTED_BLOCK_PLACEHOLDER =
  'Open this on the paired computer to see it.';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function copyOwnField<T extends object, K extends keyof T>(
  source: T,
  target: T,
  key: K,
): void {
  if (
    Object.prototype.hasOwnProperty.call(source, key) &&
    source[key] !== undefined
  ) {
    target[key] = source[key];
  }
}

function pickRecordFields(
  source: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (
      Object.prototype.hasOwnProperty.call(source, key) &&
      source[key] !== undefined
    ) {
      out[key] = source[key];
    }
  }
  return out;
}

/**
 * A workflow launch receipt from that computer, rebuilt with only its task
 * and run ids and summary (CAN-8572): its card reads the run on that
 * computer by the chat's ids, so no dir or script path crosses. A receipt
 * with no run id that's a run's stays the placeholder.
 */
function sanitizePairedWorkflowReceiptText(text: string): string {
  if (!isWorkflowLaunchReceipt(text)) return text;
  const { taskId, runId, summary } = parseWorkflowReceipt(text);
  if (runId === undefined || !/^wf_[A-Za-z0-9_-]{1,128}$/.test(runId))
    return PAIRED_WORKFLOW_RECEIPT_PLACEHOLDER;
  return [
    'Workflow launched in background.',
    ...(taskId !== undefined && /^[A-Za-z0-9_-]{1,128}$/.test(taskId)
      ? [`Task ID: ${taskId}`]
      : []),
    `Run ID: ${runId}`,
    ...(summary !== undefined ? [`Summary: ${summary}`] : []),
  ].join('\n');
}

function flattenTextContentForReceiptCheck(items: readonly unknown[]): string {
  return items
    .map((entry) => {
      if (isPlainRecord(entry) && typeof entry.text === 'string') {
        return entry.text;
      }
      return JSON.stringify(entry);
    })
    .join('\n');
}

function sanitizePairedToolResultContent(
  deviceId: string,
  content: unknown,
): unknown {
  if (typeof content === 'string') {
    return sanitizePairedWorkflowReceiptText(content);
  }
  if (Array.isArray(content)) {
    if (isWorkflowLaunchReceipt(flattenTextContentForReceiptCheck(content))) {
      return PAIRED_WORKFLOW_RECEIPT_PLACEHOLDER;
    }
    return content.map((entry: unknown) => {
      if (typeof entry === 'string') {
        return sanitizePairedWorkflowReceiptText(entry);
      }
      if (isPlainRecord(entry)) {
        if (
          (entry.type === undefined || entry.type === 'text') &&
          typeof entry.text === 'string'
        ) {
          return {
            ...(entry.type === 'text' ? { type: 'text' } : {}),
            text: sanitizePairedWorkflowReceiptText(entry.text),
          };
        }
        return sanitizePairedRecordBlock(deviceId, entry);
      }
      return makeUnsupportedPairedBlock();
    });
  }
  if (isPlainRecord(content)) {
    if (isWorkflowLaunchReceipt(JSON.stringify(content))) {
      return PAIRED_WORKFLOW_RECEIPT_PLACEHOLDER;
    }
    if (typeof content.type === 'string') {
      return sanitizePairedRecordBlock(deviceId, content);
    }
    if (typeof content.text === 'string') {
      return { text: sanitizePairedWorkflowReceiptText(content.text) };
    }
    return {};
  }
  return '';
}

type PersistedMessageBlock = PersistedChatMessage['blocks'][number];

function makeUnsupportedPairedBlock(): PersistedMessageBlock {
  return {
    type: 'text',
    text: PAIRED_UNSUPPORTED_BLOCK_PLACEHOLDER,
    verbatim: true,
  };
}

/** `{ [key]: value }`, or nothing when the value is absent. */
function optional<K extends string, V>(
  key: K,
  value: V | undefined,
): Partial<Record<K, V>> {
  const out: Partial<Record<K, V>> = {};
  if (value !== undefined) out[key] = value;
  return out;
}

/** A field's type, or the only values it may hold. */
type FieldType =
  | readonly string[]
  | 'string'
  | 'number'
  | 'boolean'
  | 'string?'
  | 'number?'
  | 'boolean?';

/** Whether each named field has its type; a `?` type may be absent. */
function hasFieldTypes(
  value: object,
  fields: Readonly<Record<string, FieldType>>,
): boolean {
  return Object.entries(fields).every(([key, type]) => {
    const field: unknown = Reflect.get(value, key);
    if (typeof type !== 'string')
      return type.some((allowed) => allowed === field);
    return (
      (type.endsWith('?') && field === undefined) ||
      typeof field === type.replace('?', '')
    );
  });
}

/** A list of records, each with its fields' types, as a block's rows must be. */
function isRowList(
  value: unknown,
  fields: Readonly<Record<string, FieldType>> = {},
): boolean {
  return (
    Array.isArray(value) &&
    value.every((row) => isPlainRecord(row) && hasFieldTypes(row, fields))
  );
}

/**
 * The fields each display-only kind reads, with their types (CAN-8572): a
 * block from that computer whose fields don't match stays a placeholder.
 */
const PAIRED_DISPLAY_BLOCK_FIELDS: Readonly<
  Partial<Record<string, Readonly<Record<string, FieldType>>>>
> = {
  hook_info: { triggerName: 'string', timestamp: 'number' },
  automation_info: { activityName: 'string?', timestamp: 'number' },
  pending_setup_info: { timestamp: 'number' },
  claude_terminal_sync_warning: { message: 'string?', timestamp: 'number' },
  account_proxy_switch: {
    account: 'string',
    previousAccount: 'string?',
    previousAtLimit: 'boolean?',
    provider: 'string?',
    sourceEventId: 'string?',
    timestamp: 'number',
  },
  rebase_resolution_info: {
    kind: ['rebase_conflict', 'stash_pop_conflict'],
    repoName: 'string',
    branchName: 'string',
    timestamp: 'number',
  },
  builtin_gh_chat_info: {
    kind: [
      'merge_conflict',
      'review_comment_triage',
      'ci_check_fix',
      'merge_queue',
    ],
    repoName: 'string?',
    branchName: 'string?',
    timestamp: 'number',
  },
  revert_info: {
    revertedFromMessageId: 'string',
    revertedFromTimestamp: 'number',
    totalInsertions: 'number',
    totalDeletions: 'number',
    timestamp: 'number',
  },
  voice_turn: { speaker: 'string', text: 'string', timestamp: 'number' },
  compaction_info: {
    provider: 'string',
    interfaceMode: ['canopy', 'claude-code', 'auto'],
    reason: 'string?',
    summary: 'string?',
    sourceEventId: 'string?',
    timestamp: 'number',
  },
  codex_agent_call: {
    agentBlockId: 'string',
    callId: 'string',
    tool: 'string',
    status: 'string',
    senderThreadId: 'string',
    prompt: 'string',
    model: 'string?',
    reasoningEffort: 'string?',
  },
};

/** A record whose every entry is a record that passes `check`. */
function isRecordOfRecords(
  value: unknown,
  check: (entry: Record<string, unknown>) => boolean = () => true,
): boolean {
  return (
    isPlainRecord(value) &&
    Object.values(value).every((entry) => isPlainRecord(entry) && check(entry))
  );
}

/** A record with each value mapped. */
function mapValues<V, W>(
  record: Record<string, V>,
  map: (value: V) => W,
): Record<string, W> {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, map(value)]),
  );
}

const isOptionalString = (value: unknown): boolean =>
  value === undefined || typeof value === 'string';

const MAX_PAIRED_AUTH_FAILURES = 32;

function copyPairedAuthRecovery(
  recovery: AuthRecoveryMethod,
): AuthRecoveryMethod {
  switch (recovery.kind) {
    case 'provider_terminal':
      return { kind: recovery.kind, provider: recovery.provider };
    case 'mcp_oauth':
      return {
        kind: recovery.kind,
        serverId: recovery.serverId,
        configId: recovery.configId,
      };
    case 'settings_deeplink': {
      const target = recovery.target;
      return {
        kind: recovery.kind,
        target:
          target.page === 'mcp-servers'
            ? {
                page: target.page,
                ...(target.serverId !== undefined
                  ? { serverId: target.serverId }
                  : {}),
              }
            : target.page === 'integrations'
              ? { page: target.page, integration: target.integration }
              : { page: target.page, provider: target.provider },
      };
    }
    default:
      return { kind: recovery.kind };
  }
}

/**
 * A block's sign-in failures, each copied field by field (CAN-9186). Every
 * well-formed one is kept, valid or not, so the card reads the same verdict
 * as on that computer.
 */
function copyPairedAuthFailures(block: {
  authFailure?: unknown;
  authFailures?: unknown;
}): AuthDependencyFailure[] | undefined {
  // Bounded: a real turn lists a few dependencies.
  const listed: readonly unknown[] = Array.isArray(block.authFailures)
    ? block.authFailures.slice(0, MAX_PAIRED_AUTH_FAILURES)
    : [];
  const failures = [...listed, block.authFailure]
    .filter(isAuthDependencyFailureShape)
    .map((failure) => ({
      dependencyClass: failure.dependencyClass,
      dependencyId: failure.dependencyId,
      displayName: failure.displayName,
      failureClass: failure.failureClass,
      recovery: copyPairedAuthRecovery(failure.recovery),
      ...(failure.detail !== undefined ? { detail: failure.detail } : {}),
    }));
  return failures.length > 0 ? failures : undefined;
}

function sanitizePairedApprovalMode(
  mode: unknown,
): 'ask' | 'auto' | 'full-access' | undefined {
  return mode === 'ask' || mode === 'auto' || mode === 'full-access'
    ? mode
    : undefined;
}

/** Marks a paired saved image by its block position, never its path (CAN-9186). */
export const PAIRED_IMAGE_PATH_PREFIX = 'paired-image:';

/** The block position a paired image's marker names, or undefined. */
export function pairedImageBlockOrdinal(path: string): number | undefined {
  if (!path.startsWith(PAIRED_IMAGE_PATH_PREFIX)) return undefined;
  const ordinal = Number(path.slice(PAIRED_IMAGE_PATH_PREFIX.length));
  return Number.isSafeInteger(ordinal) && ordinal >= 0 ? ordinal : undefined;
}

/**
 * Rebuilds every incoming persisted message block from a per-type allowlist.
 * Drops `path` on image blocks (a saved one keeps only its position marker),
 * external output/text/input refs, visual/artifact refs, unsupported block
 * kinds, and any unknown peer-supplied keys.
 */
function sanitizePairedBlock(
  deviceId: string,
  block: PersistedMessageBlock,
  ordinal?: number,
): PersistedMessageBlock {
  // A string type naming one of the table's own kinds, never an inherited
  // key such as `__proto__`.
  const type: unknown = block.type;
  if (typeof type !== 'string') return makeUnsupportedPairedBlock();
  const fields = Object.prototype.hasOwnProperty.call(
    PAIRED_DISPLAY_BLOCK_FIELDS,
    block.type,
  )
    ? PAIRED_DISPLAY_BLOCK_FIELDS[block.type]
    : undefined;
  if (fields !== undefined && !hasFieldTypes(block, fields))
    return makeUnsupportedPairedBlock();
  switch (block.type) {
    case 'image':
      return {
        type: 'image',
        path:
          block.dataUrl === undefined &&
          typeof block.path === 'string' &&
          block.path !== '' &&
          ordinal !== undefined
            ? `${PAIRED_IMAGE_PATH_PREFIX}${ordinal}`
            : '',
        alt: block.alt,
        ...(block.dataUrl !== undefined ? { dataUrl: block.dataUrl } : {}),
      };
    case 'text': {
      const sanitized: Extract<PersistedMessageBlock, { type: 'text' }> = {
        type: 'text',
        text: block.text,
      };
      if (block.verbatim !== undefined) sanitized.verbatim = block.verbatim;
      if (block.steering !== undefined) {
        sanitized.steering = {
          startsTurn: block.steering.startsTurn,
          ...(block.steering.rootUserMessageId !== undefined
            ? { rootUserMessageId: block.steering.rootUserMessageId }
            : {}),
        };
      }
      if (block.asyncQuestion !== undefined) {
        sanitized.asyncQuestion = {
          requestId: qualifyPairedId(deviceId, block.asyncQuestion.requestId),
          questions: block.asyncQuestion.questions.map((item) => ({
            title: item.title,
            options: Array.isArray(item.options) ? [...item.options] : null,
          })),
        };
      }
      if (block.asyncQuestionAnswer !== undefined) {
        sanitized.asyncQuestionAnswer = {
          requestId: qualifyPairedId(
            deviceId,
            block.asyncQuestionAnswer.requestId,
          ),
          startsTurn: block.asyncQuestionAnswer.startsTurn,
          answers: block.asyncQuestionAnswer.answers.map((answer) => ({
            question: answer.question,
            selectedOptions: [...answer.selectedOptions],
            ...(answer.freeformText !== undefined
              ? { freeformText: answer.freeformText }
              : {}),
          })),
        };
      }
      const verification = readAntigravityVerification(
        block.antigravityVerification,
      );
      if (verification) sanitized.antigravityVerification = verification;
      if (block.providerErrorDetails !== undefined) {
        sanitized.providerErrorDetails = block.providerErrorDetails;
      }
      // Failure cards, which say where to act or act on that computer.
      const authFailures = copyPairedAuthFailures(block);
      if (authFailures) sanitized.authFailures = authFailures;
      if (isClaudeAiCreditsFallbackErrorCode(block.errorCode))
        sanitized.errorCode = block.errorCode;
      const resumeFailure = readSessionResumeFailure(
        block.sessionResumeFailure,
      );
      if (resumeFailure) sanitized.sessionResumeFailure = resumeFailure;
      const modelAccess = readCodexAccountModelAccessFailure(
        block.modelAccessFailure,
      );
      if (modelAccess) sanitized.modelAccessFailure = modelAccess;
      return sanitized;
    }
    case 'thinking':
      return {
        type: 'thinking',
        text: block.text,
      };
    case 'tool_use':
      return {
        type: 'tool_use',
        toolUseId: block.toolUseId,
        toolName: block.toolName,
        input: block.input,
        ...(block.display !== undefined
          ? {
              display: {
                toolName: block.display.toolName,
                input: block.display.input,
              },
            }
          : {}),
      };
    case 'tool_result': {
      const sanitized: Extract<PersistedMessageBlock, { type: 'tool_result' }> =
        {
          type: 'tool_result',
          toolUseId: block.toolUseId,
          toolName: block.toolName,
          output: sanitizePairedWorkflowReceiptText(block.output),
          isError: block.isError,
        };
      if (block.interruption !== undefined) {
        sanitized.interruption = block.interruption;
      }
      if (block.outputTruncated === true) {
        sanitized.outputTruncated = true;
      }
      const authFailures = copyPairedAuthFailures(block);
      if (authFailures) sanitized.authFailures = authFailures;
      // Its full output, read from that computer by ids (CAN-9186).
      if (isPersistedToolOutputReference(block.fullOutputRef)) {
        sanitized.fullOutputRef = { ...block.fullOutputRef };
      }
      // Its visual, read from that computer by ids (CAN-9383).
      const visual = CoreChatVisualReferenceSchema.safeParse(block.visualRef);
      if (visual.success) sanitized.visualRef = visual.data;
      // The capabilities its tool made, as their receipts (CAN-9383): a
      // chat here opens only the ones that aren't local to that computer.
      const receipts = serializeAgentArtifactReceipts(block.agentArtifacts);
      if (receipts.length > 0) sanitized.agentArtifacts = receipts;
      return sanitized;
    }
    case 'turn_timer': {
      const sanitized: Extract<PersistedMessageBlock, { type: 'turn_timer' }> =
        {
          type: 'turn_timer',
          completedAt: block.completedAt,
        };
      if (block.turnId !== undefined) sanitized.turnId = block.turnId;
      if (block.userMessageId !== undefined) {
        sanitized.userMessageId = block.userMessageId;
      }
      if (block.spawnedBy !== undefined) {
        const spawnedBy: NonNullable<typeof sanitized.spawnedBy> = {};
        if (block.spawnedBy.taskId !== undefined) {
          spawnedBy.taskId = block.spawnedBy.taskId;
        }
        if (block.spawnedBy.toolUseId !== undefined) {
          spawnedBy.toolUseId = block.spawnedBy.toolUseId;
        }
        if (block.spawnedBy.event === true) spawnedBy.event = true;
        if (block.spawnedBy.scheduled === true) spawnedBy.scheduled = true;
        if (block.spawnedBy.toolsLoaded === true) spawnedBy.toolsLoaded = true;
        if (block.spawnedBy.peerMessage === true) spawnedBy.peerMessage = true;
        sanitized.spawnedBy = spawnedBy;
      }
      if (block.startedAt !== undefined) sanitized.startedAt = block.startedAt;
      if (block.pausedAt !== undefined) sanitized.pausedAt = block.pausedAt;
      if (block.resumedAt !== undefined) sanitized.resumedAt = block.resumedAt;
      if (Array.isArray(block.pauseOwnerIds)) {
        sanitized.pauseOwnerIds = block.pauseOwnerIds.map((id) =>
          qualifyPairedTimerPauseOwnerId(deviceId, id),
        );
      }
      if (block.accumulatedPausedDurationMs !== undefined) {
        sanitized.accumulatedPausedDurationMs =
          block.accumulatedPausedDurationMs;
      }
      if (block.outcome !== undefined) sanitized.outcome = block.outcome;
      return sanitized;
    }
    case 'approval_resolution_info': {
      const mode = sanitizePairedApprovalMode(block.mode);
      if (mode === undefined || block.resolvedBy !== 'mode-change') {
        return makeUnsupportedPairedBlock();
      }
      const previousMode = sanitizePairedApprovalMode(block.previousMode);
      return {
        type: 'approval_resolution_info',
        timestamp: block.timestamp,
        resolvedBy: 'mode-change',
        mode,
        ...(previousMode !== undefined ? { previousMode } : {}),
        titles: Array.isArray(block.titles)
          ? block.titles.filter(
              (title): title is string => typeof title === 'string',
            )
          : [],
      };
    }
    // Display-only markers, rebuilt from their fields (CAN-8572). Host paths
    // (a reference's absolutePath, a compaction's transcriptPath, a revert's
    // tree refs and summary path) stay on that computer, session ids are
    // scoped to it, and a block whose nested rows aren't records stays a
    // placeholder.
    case 'hook_info':
      return {
        type: 'hook_info',
        triggerName: block.triggerName,
        timestamp: block.timestamp,
      };
    case 'automation_info':
      return {
        type: 'automation_info',
        timestamp: block.timestamp,
        ...optional('activityName', block.activityName),
      };
    case 'pending_setup_info':
      return { type: 'pending_setup_info', timestamp: block.timestamp };
    case 'claude_terminal_sync_warning':
      return {
        type: 'claude_terminal_sync_warning',
        timestamp: block.timestamp,
        ...optional('message', block.message),
      };
    case 'account_proxy_switch':
      return {
        type: 'account_proxy_switch',
        timestamp: block.timestamp,
        account: block.account,
        ...optional('previousAccount', block.previousAccount),
        ...optional('previousAtLimit', block.previousAtLimit),
        ...optional('provider', block.provider),
        ...optional('sourceEventId', block.sourceEventId),
      };
    case 'rebase_resolution_info':
      return {
        type: 'rebase_resolution_info',
        kind: block.kind,
        repoName: block.repoName,
        branchName: block.branchName,
        timestamp: block.timestamp,
      };
    case 'builtin_gh_chat_info':
      return {
        type: 'builtin_gh_chat_info',
        kind: block.kind,
        timestamp: block.timestamp,
        ...optional('repoName', block.repoName),
        ...optional('branchName', block.branchName),
      };
    case 'revert_info':
      if (
        !isRowList(block.files, {
          path: 'string',
          status: 'string',
          insertions: 'number',
          deletions: 'number',
        })
      )
        return makeUnsupportedPairedBlock();
      return {
        type: 'revert_info',
        timestamp: block.timestamp,
        revertedFromMessageId: block.revertedFromMessageId,
        revertedFromTimestamp: block.revertedFromTimestamp,
        files: block.files.map(({ path, status, insertions, deletions }) => ({
          path,
          status,
          insertions,
          deletions,
        })),
        totalInsertions: block.totalInsertions,
        totalDeletions: block.totalDeletions,
      };
    case 'claude_mods_skipped':
      // Plugin ids and skip reasons as that computer's own transcript checks them.
      if (!isClaudeModsSkippedBlock(block)) return makeUnsupportedPairedBlock();
      return {
        type: 'claude_mods_skipped',
        timestamp: block.timestamp,
        mods: block.mods.map(({ pluginId, reason }) => ({ pluginId, reason })),
        ...optional('sourceEventId', block.sourceEventId),
      };
    case 'approval_safety_denied_info': {
      const parsed = approvalSafetyDeniedInfoSchema.safeParse(block);
      return parsed.success ? parsed.data : makeUnsupportedPairedBlock();
    }
    // Renders nothing; the activation record stays on that computer.
    case 'mcp_activation':
      return { type: 'mcp_activation', record: null };
    case 'file_references':
      if (
        !isRowList(block.references, {
          displayPath: 'string',
          repoName: 'string?',
          kind: 'string?',
          textStart: 'number?',
        })
      )
        return makeUnsupportedPairedBlock();
      return {
        type: 'file_references',
        references: block.references.map((reference) => ({
          // A path from that computer's disk reads as its last name.
          displayPath: /^([\\/]|[A-Za-z]:)/.test(reference.displayPath)
            ? (reference.displayPath.split(/[\\/]/).pop() ?? '')
            : reference.displayPath,
          absolutePath: '',
          ...optional('repoName', reference.repoName),
          ...optional('kind', reference.kind),
          ...optional('textStart', reference.textStart),
        })),
      };
    case 'voice_turn': {
      if (block.speaker !== 'user' && block.speaker !== 'agent')
        return makeUnsupportedPairedBlock();
      const sessionId = scopedPairedId(deviceId, block.sessionId);
      const handoffId = scopedPairedId(deviceId, block.handoffId);
      if (
        sessionId === undefined ||
        (block.handoffId !== undefined && handoffId === undefined)
      ) {
        return makeUnsupportedPairedBlock();
      }
      return {
        type: 'voice_turn',
        speaker: block.speaker,
        text: block.text,
        timestamp: block.timestamp,
        sessionId,
        ...optional('handoffId', handoffId),
      };
    }
    case 'compaction_info': {
      const sessionId = scopedPairedId(deviceId, block.sessionId);
      if (block.sessionId !== undefined && sessionId === undefined) {
        return makeUnsupportedPairedBlock();
      }
      return {
        type: 'compaction_info',
        timestamp: block.timestamp,
        provider: block.provider,
        interfaceMode: block.interfaceMode,
        ...optional('sessionId', sessionId),
        ...optional('reason', block.reason),
        ...optional('summary', block.summary),
        ...optional('sourceEventId', block.sourceEventId),
      };
    }
    // Thread ids stay as that computer sent them, as the same chat's
    // messages carry them (`codexThreadId`), so the two still match.
    case 'codex_agent_call':
      if (
        !Array.isArray(block.receiverThreadIds) ||
        !block.receiverThreadIds.every((id) => typeof id === 'string') ||
        !isRecordOfRecords(
          block.agentsStates,
          (state) =>
            hasFieldTypes(state, { status: 'string' }) &&
            (state.message === null ||
              hasFieldTypes(state, { message: 'string?' })),
        ) ||
        !(
          block.receiverAgents === undefined ||
          isRecordOfRecords(block.receiverAgents, (agent) =>
            ['nickname', 'role', 'agentPath', 'model', 'reasoningEffort'].every(
              (key) => isOptionalString(agent[key]),
            ),
          )
        ) ||
        !(
          block.receiverTimes === undefined ||
          isRecordOfRecords(block.receiverTimes, (times) =>
            hasFieldTypes(times, {
              startedAt: 'number?',
              settledAt: 'number?',
            }),
          )
        )
      ) {
        return makeUnsupportedPairedBlock();
      }
      return {
        type: 'codex_agent_call',
        agentBlockId: block.agentBlockId,
        callId: block.callId,
        tool: block.tool,
        status: block.status,
        senderThreadId: block.senderThreadId,
        receiverThreadIds: [...block.receiverThreadIds],
        prompt: block.prompt,
        ...optional('model', block.model),
        ...optional('reasoningEffort', block.reasoningEffort),
        // Each thread's record rebuilt from its known fields alone.
        agentsStates: mapValues(block.agentsStates, ({ status, message }) => ({
          status,
          ...optional('message', message),
        })),
        ...optional(
          'receiverAgents',
          block.receiverAgents &&
            mapValues(block.receiverAgents, (agent) => ({
              ...optional('nickname', agent.nickname),
              ...optional('role', agent.role),
              ...optional('agentPath', agent.agentPath),
              ...optional('model', agent.model),
              ...optional('reasoningEffort', agent.reasoningEffort),
            })),
        ),
        ...optional(
          'receiverTimes',
          block.receiverTimes &&
            mapValues(block.receiverTimes, ({ startedAt, settledAt }) => ({
              ...optional('startedAt', startedAt),
              ...optional('settledAt', settledAt),
            })),
        ),
      };
    case 'delegated_agent_call':
      return sanitizePairedDelegatedAgentBlock(deviceId, block);
    default:
      return makeUnsupportedPairedBlock();
  }
}

/**
 * A delegated card's state from that computer (CAN-9185), which a loaded
 * stream card overlays, so it shows when the delegation settles: bounded by
 * its schema, without host output references, and with its delegation ids
 * scoped to that computer. One that fails is undefined, and its change
 * doesn't cross, so the card keeps what it showed.
 */
function pairedCardState(
  deviceId: string,
  value: unknown,
): CardStateV2 | undefined {
  const parsed = CardStateV2Schema.safeParse(value);
  if (!parsed.success) return undefined;
  const { canonical, childDelegationIds, stoppedBy, ...draft } = parsed.data;
  const children = childDelegationIds?.map((id) =>
    scopedPairedId(deviceId, id),
  );
  const stopper =
    stoppedBy?.kind === 'agent' && stoppedBy.delegationId !== undefined
      ? scopedPairedId(deviceId, stoppedBy.delegationId)
      : undefined;
  if (
    children?.some((id) => id === undefined) ||
    (stoppedBy?.kind === 'agent' &&
      stoppedBy.delegationId !== undefined &&
      stopper === undefined)
  )
    return undefined;
  let shown: CardStateV2['canonical'];
  if (canonical !== undefined) {
    const {
      finalTextRef: _final,
      partialTextRef: _partial,
      ...rest
    } = canonical;
    void _final;
    void _partial;
    shown = rest;
  }
  return {
    ...draft,
    ...optional(
      'childDelegationIds',
      children?.filter((id): id is string => id !== undefined),
    ),
    ...optional(
      'stoppedBy',
      stoppedBy?.kind === 'agent'
        ? { ...stoppedBy, ...optional('delegationId', stopper) }
        : stoppedBy,
    ),
    ...optional('canonical', shown),
  };
}

/**
 * A delegated agent's card from that computer (CAN-9185), through the bounded
 * projection web Remote Control's cards use, with its delegation ids scoped to
 * that computer. Host references (`partialTextRef`, `finalTextRef`) never
 * cross, and tool and turn ids stay as the chat's own blocks carry them.
 */
function sanitizePairedDelegatedAgentBlock(
  deviceId: string,
  block: Extract<PersistedMessageBlock, { type: 'delegated_agent_call' }>,
): PersistedMessageBlock {
  // A stream card settled by its overlay keeps only its selected model; its
  // route is rebuilt from that so the reopened chat still shows the card
  // (CAN-9414).
  const routed =
    block.routeSnapshot === undefined &&
    block.requestedModelId === undefined &&
    typeof block.selectedModelId === 'string' &&
    typeof block.runtimeModelId === 'string' &&
    typeof block.targetHarnessId === 'string'
      ? {
          ...block,
          routeSnapshot: {
            selectedModelId: block.selectedModelId,
            runtimeModelId: block.runtimeModelId,
            harnessId: block.targetHarnessId,
          },
        }
      : block;
  const part = projectRemoteControlDelegationPart({
    kind: 'agent',
    data: { delegation: routed, subBlocks: [] },
  });
  const projected: unknown = isPlainRecord(part?.data)
    ? part.data.delegation
    : undefined;
  if (!isPlainRecord(projected)) return makeUnsupportedPairedBlock();
  const fields: Record<string, unknown> = projected;
  if (!isAgentDelegationCardData(projected))
    return makeUnsupportedPairedBlock();
  const card: AgentDelegationCardData = projected;
  const text = (key: string): string =>
    typeof fields[key] === 'string' ? fields[key] : '';
  const { runGeneration } = card;
  const { sequence, createdAt } = fields;
  // Ids come from the block itself: the projection shortens strings in a large
  // card, and the card matches its tool call and delegation by the full id.
  const { parentTurnId, parentToolCallId } = block;
  const children: unknown = block.childDelegationIds;
  // Every delegation id is scoped to that computer; one that can't be (such
  // as one already scoped to another authority) never crosses.
  const delegationId = scopedPairedId(deviceId, block.delegationId);
  const parentDelegationId =
    block.parentDelegationId === undefined
      ? undefined
      : scopedPairedId(deviceId, block.parentDelegationId);
  const childDelegationIds = Array.isArray(children)
    ? children.map((id) => scopedPairedId(deviceId, id))
    : undefined;
  if (
    (children !== undefined && !Array.isArray(children)) ||
    runGeneration === undefined ||
    typeof sequence !== 'number' ||
    typeof createdAt !== 'number' ||
    typeof parentTurnId !== 'string' ||
    typeof parentToolCallId !== 'string' ||
    delegationId === undefined ||
    (block.parentDelegationId !== undefined &&
      parentDelegationId === undefined) ||
    childDelegationIds?.some((id) => id === undefined)
  )
    return makeUnsupportedPairedBlock();
  return {
    ...card,
    type: 'delegated_agent_call',
    delegationId,
    agentBlockId: delegationBlockId(delegationId, runGeneration),
    runGeneration,
    sequence,
    parentTurnId,
    parentToolCallId,
    createdAt,
    selectedModelId: text('selectedModelId'),
    runtimeModelId: text('runtimeModelId'),
    targetHarnessId: text('targetHarnessId'),
    ...optional('parentDelegationId', parentDelegationId),
    ...optional(
      'childDelegationIds',
      childDelegationIds?.filter((id): id is string => id !== undefined),
    ),
  };
}

const PAIRED_MESSAGE_OPTIONAL_KEYS = [
  'hidden',
  'cancelled',
  'userMessageSource',
  'autoResume',
  'agentSent',
  'parentToolUseId',
  'parentBlockId',
  'delegationSequence',
  'delegationAuthor',
  'delegationDelivery',
  'delegationSegment',
  'codexThreadId',
  'codexTurnId',
  'inputMode',
  'watcherFired',
  'claudeUuid',
] as const satisfies readonly (keyof PersistedChatMessage)[];

/**
 * Rebuilds a peer-supplied chat message from an explicit allowlist.
 * Drops `attachmentPaths`, `attachmentPromptContexts`, `blocksRef`, and any
 * unknown peer-supplied fields so local preview handlers never read a path
 * supplied by another computer.
 */
export function sanitizePairedMessage(
  deviceId: string,
  message: PersistedChatMessage,
): PersistedChatMessage {
  const sanitized: PersistedChatMessage = {
    id: message.id,
    role: message.role,
    blocks: message.blocks.map((block, ordinal) =>
      sanitizePairedBlock(deviceId, block, ordinal),
    ),
    timestamp: message.timestamp,
  };
  for (const key of PAIRED_MESSAGE_OPTIONAL_KEYS) {
    copyOwnField(message, sanitized, key);
  }
  return sanitized;
}

const PAIRED_QUEUED_MESSAGE_OPTIONAL_KEYS = [
  'supersedesUserMessageId',
  'promptSource',
  'autoResume',
  'inputMode',
  'revision',
  'turnPhase',
  'editLocked',
  'forceLocked',
  'canSteer',
  'steerBlockedByCapabilityChange',
  'waitingReason',
  'heldRemoteSenderLabel',
  'retryBlockedReason',
  'retryable',
  'blockedByBackgroundWork',
  'restartHeldChanges',
  'watcherFired',
  'agentSent',
] as const satisfies readonly (keyof HostQueuedMessageView)[];

function sanitizePairedQueuedMessage(
  entry: HostQueuedMessageView,
): HostQueuedMessageView {
  const sanitized: HostQueuedMessageView = {
    id: entry.id,
    text: entry.text,
    origin: entry.origin,
    enqueuedAtMs: entry.enqueuedAtMs,
  };
  for (const key of PAIRED_QUEUED_MESSAGE_OPTIONAL_KEYS) {
    copyOwnField(entry, sanitized, key);
  }
  // A paired computer's code joins only from the closed set, beside the
  // reason it explains (CAN-9857).
  if (
    sanitized.waitingReason === 'steer_unavailable' &&
    isQueuedMessageSteerRefusal(entry.steerRefusal)
  ) {
    sanitized.steerRefusal = entry.steerRefusal;
  }
  return sanitized;
}

const PAIRED_QUEUED_REQUEST_OPTIONAL_KEYS = [
  'resumesInterruptedTurn',
  'autoResume',
  'modelSelectionMode',
  'title',
  'planMode',
  'approvalMode',
  'thinkingLevel',
  'model',
  'inputMode',
  'watcherFired',
  'agentSent',
] as const satisfies readonly (keyof ChatSendMessageRequest)[];

function sanitizePairedQueuedRequest(
  deviceId: string | undefined,
  request: ChatSendMessageRequest,
): ChatSendMessageRequest {
  const sanitized: ChatSendMessageRequest = {
    projectId:
      deviceId !== undefined
        ? qualifyPairedId(deviceId, request.projectId)
        : request.projectId,
    worktreeId:
      deviceId !== undefined
        ? qualifyPairedId(deviceId, request.worktreeId)
        : request.worktreeId,
    chatId:
      deviceId !== undefined
        ? qualifyPairedId(deviceId, request.chatId)
        : request.chatId,
    userMessageId: request.userMessageId,
    text: request.text,
  };
  for (const key of PAIRED_QUEUED_REQUEST_OPTIONAL_KEYS) {
    copyOwnField(request, sanitized, key);
  }
  return sanitized;
}

function sanitizePairedHostQueuedMessage(
  deviceId: string | undefined,
  entry: PersistedHostQueuedMessage,
): PersistedHostQueuedMessage {
  const sanitized: PersistedHostQueuedMessage = {
    id: entry.id,
    request: sanitizePairedQueuedRequest(deviceId, entry.request),
    origin: entry.origin,
    enqueuedAtMs: entry.enqueuedAtMs,
  };
  if (entry.dispatching === true) sanitized.dispatching = true;
  if (entry.admitting === true) sanitized.admitting = true;
  if (entry.revision !== undefined) sanitized.revision = entry.revision;
  return sanitized;
}

export function sanitizePairedRuntimeState(
  runtime: ChatRuntimeState,
  deviceId?: string,
): ChatRuntimeState {
  const sanitized: ChatRuntimeState = {
    status: runtime.status,
    queuedMessageIds: Array.isArray(runtime.queuedMessageIds)
      ? [...runtime.queuedMessageIds]
      : [],
  };
  if (runtime.steeringCapabilities !== undefined) {
    sanitized.steeringCapabilities = runtime.steeringCapabilities;
  }
  if (runtime.turn !== undefined) {
    sanitized.turn = runtime.turn;
  }
  if (runtime.activeTurn !== undefined) {
    sanitized.activeTurn = {
      userMessageId: runtime.activeTurn.userMessageId,
      startedAt: runtime.activeTurn.startedAt,
      ...(runtime.activeTurn.sessionId !== undefined
        ? { sessionId: runtime.activeTurn.sessionId }
        : {}),
    };
  }
  if (Array.isArray(runtime.queuedMessages)) {
    sanitized.queuedMessages = runtime.queuedMessages.map((entry) =>
      sanitizePairedHostQueuedMessage(deviceId, entry),
    );
  }
  if (runtime.error !== undefined) {
    sanitized.error = {
      code: runtime.error.code,
      message: runtime.error.message,
      retryable: runtime.error.retryable,
      occurredAt: runtime.error.occurredAt,
    };
  }

  if (runtime.lastActivityAt !== undefined) {
    sanitized.lastActivityAt = runtime.lastActivityAt;
  }
  return sanitized;
}

const PAIRED_TRANSCRIPT_PAGE_OPTIONAL_KEYS = [
  'runTruncated',
  'view',
  'turnId',
  'messageOrdinals',
  'turns',
  'before',
  'cursor',
  'turnEnds',
] as const satisfies readonly (keyof Omit<
  TranscriptPage,
  'messages' | 'latestHumanMessage'
>)[];

function sanitizePairedTranscriptWindow(
  deviceId: string,
  transcriptWindow: PersistedChatTab['transcriptWindow'],
): PersistedChatTab['transcriptWindow'] {
  if (transcriptWindow === undefined) {
    return undefined;
  }
  const sanitized: NonNullable<PersistedChatTab['transcriptWindow']> = {
    totalMessages: transcriptWindow.totalMessages,
    transcriptRevision: transcriptWindow.transcriptRevision,
  };
  for (const key of PAIRED_TRANSCRIPT_PAGE_OPTIONAL_KEYS) {
    copyOwnField(transcriptWindow, sanitized, key);
  }
  if (transcriptWindow.latestHumanMessage !== undefined) {
    sanitized.latestHumanMessage = sanitizePairedMessage(
      deviceId,
      transcriptWindow.latestHumanMessage,
    );
  }
  return sanitized;
}

export function sanitizePairedTranscriptPage(
  deviceId: string,
  page: TranscriptPage,
): TranscriptPage {
  const sanitized: TranscriptPage = {
    messages: page.messages.map((message) =>
      sanitizePairedMessage(deviceId, message),
    ),
    totalMessages: page.totalMessages,
    transcriptRevision: page.transcriptRevision,
  };
  for (const key of PAIRED_TRANSCRIPT_PAGE_OPTIONAL_KEYS) {
    copyOwnField(page, sanitized, key);
  }
  if (page.latestHumanMessage !== undefined) {
    sanitized.latestHumanMessage = sanitizePairedMessage(
      deviceId,
      page.latestHumanMessage,
    );
  }
  return sanitized;
}

const PAIRED_TRANSCRIPT_DESCRIPTOR_OPTIONAL_KEYS = [
  'hasOrdinaryActiveRows',
  'committedDigest',
  'messageCount',
  'userMessageCount',
  'firstMessageAt',
  'lastMessageAt',
  'lastMessageId',
  'lastMessageRole',
  'lastAssistantPreview',
] as const satisfies readonly (keyof TranscriptDescriptor)[];

/** At most this many rows of a todo list cross from another computer. */
const PAIRED_TODO_LIMIT = 200;
/** A todo's id and text cross at most this long. */
const PAIRED_TODO_TEXT_LIMIT = 4_000;

function isTodoStatus(status: unknown): status is TodoItem['status'] {
  return (
    status === 'pending' || status === 'in_progress' || status === 'completed'
  );
}

/**
 * A chat's todo list from another computer, which the Activity's Agent tasks
 * show (CAN-7777): only rows with a string id and text and a known status,
 * each bounded, and at most {@link PAIRED_TODO_LIMIT} of them.
 */
function sanitizePairedTodos(value: unknown): TodoItem[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const todos: TodoItem[] = [];
  for (const row of value.slice(0, PAIRED_TODO_LIMIT)) {
    if (typeof row !== 'object' || row === null) continue;
    const id: unknown = Reflect.get(row, 'id');
    const content: unknown = Reflect.get(row, 'content');
    const status: unknown = Reflect.get(row, 'status');
    if (typeof id !== 'string' || typeof content !== 'string') continue;
    if (!isTodoStatus(status)) continue;
    todos.push({
      id: id.slice(0, PAIRED_TODO_TEXT_LIMIT),
      content: content.slice(0, PAIRED_TODO_TEXT_LIMIT),
      status,
    });
  }
  return todos;
}

function sanitizePairedTranscriptDescriptor(
  transcript: TranscriptDescriptor,
): TranscriptDescriptor {
  const sanitized: TranscriptDescriptor = {
    format: transcript.format,
    committedMessageCount: transcript.committedMessageCount,
    committedByteLength: transcript.committedByteLength,
    transcriptRevision: transcript.transcriptRevision,
    hasActiveSidecar: transcript.hasActiveSidecar,
  };
  for (const key of PAIRED_TRANSCRIPT_DESCRIPTOR_OPTIONAL_KEYS) {
    copyOwnField(transcript, sanitized, key);
  }
  const todos = sanitizePairedTodos(transcript.todos);
  if (todos !== undefined) sanitized.todos = todos;
  const taskTodos = sanitizePairedTodos(transcript.taskTodos);
  if (taskTodos !== undefined) sanitized.taskTodos = taskTodos;
  return sanitized;
}

function sanitizePairedQuestionItem(
  item: PersistedPendingQuestion['questions'][number],
): PersistedPendingQuestion['questions'][number] {
  const out: PersistedPendingQuestion['questions'][number] = {
    question: item.question,
    options: Array.isArray(item.options) ? [...item.options] : [],
  };
  if (item.id !== undefined) out.id = item.id;
  if (item.header !== undefined) out.header = item.header;
  if (item.multiSelect !== undefined) out.multiSelect = item.multiSelect;
  if (Array.isArray(item.optionDescriptions)) {
    out.optionDescriptions = [...item.optionDescriptions];
  }
  if (item.allowOther !== undefined) out.allowOther = item.allowOther;
  if (item.secret !== undefined) out.secret = item.secret;
  if (item.keepTextOnPick !== undefined)
    out.keepTextOnPick = item.keepTextOnPick;
  if (item.control !== undefined) out.control = item.control;
  if (item.required !== undefined) out.required = item.required;
  if (item.placeholder !== undefined) out.placeholder = item.placeholder;
  if (item.secretRequest !== undefined) {
    out.secretRequest = {
      reason: item.secretRequest.reason,
      agentName: item.secretRequest.agentName,
      accessMode: item.secretRequest.accessMode,
      storage: item.secretRequest.storage,
      secrets: item.secretRequest.secrets.map((secret) => ({
        name: secret.name,
        ...(secret.label !== undefined ? { label: secret.label } : {}),
        ...(secret.description !== undefined
          ? { description: secret.description }
          : {}),
        ...(secret.kind !== undefined ? { kind: secret.kind } : {}),
        ...(secret.required !== undefined ? { required: secret.required } : {}),
        ...(secret.hint !== undefined ? { hint: secret.hint } : {}),
        ...(secret.held !== undefined ? { held: secret.held } : {}),
      })),
    };
  }
  return out;
}

function qualifyPendingQuestion(
  deviceId: string,
  question: PersistedPendingQuestion,
): PersistedPendingQuestion {
  const qualified: PersistedPendingQuestion = {
    requestId: qualifyPairedId(deviceId, question.requestId),
    chatId: qualifyPairedId(deviceId, question.chatId),
    questions: question.questions.map(sanitizePairedQuestionItem),
  };
  if (question.delivery !== undefined) qualified.delivery = question.delivery;
  if (question.dismissedAt !== undefined) {
    qualified.dismissedAt = question.dismissedAt;
  }
  if (question.answeredAt !== undefined) {
    qualified.answeredAt = question.answeredAt;
  }
  if (question.toolUseId !== undefined)
    qualified.toolUseId = question.toolUseId;
  if (Array.isArray(question.answers)) {
    qualified.answers = question.answers.map((answer) => ({
      question: answer.question,
      selectedOptions: [...answer.selectedOptions],
      ...(answer.freeformText !== undefined
        ? { freeformText: answer.freeformText }
        : {}),
    }));
  }
  return qualified;
}

function sanitizePairedApprovalFileChange(
  change: ApprovalFileChange,
): ApprovalFileChange {
  if (change.kind === 'edit') {
    return {
      kind: 'edit',
      oldText: change.oldText,
      newText: change.newText,
      ...(change.replaceAll !== undefined
        ? { replaceAll: change.replaceAll }
        : {}),
      ...(change.truncated !== undefined
        ? { truncated: change.truncated }
        : {}),
    };
  }
  return {
    kind: 'write',
    content: change.content,
    ...(change.truncated !== undefined ? { truncated: change.truncated } : {}),
  };
}

/** An app-action card's Details rows, kept only in the protocol's shape. */
function pairedApprovalFacts(facts: unknown): {
  facts?: { label: string; value: string }[];
} {
  if (!Array.isArray(facts) || facts.length > 10) return {};
  const kept: { label: string; value: string }[] = [];
  for (const fact of facts) {
    if (typeof fact !== 'object' || fact === null) return {};
    const label: unknown = Reflect.get(fact, 'label');
    const value: unknown = Reflect.get(fact, 'value');
    if (typeof label !== 'string' || typeof value !== 'string') return {};
    kept.push({ label, value });
  }
  return kept.length === 0 ? {} : { facts: kept };
}

function sanitizePairedApprovalDetails(
  details: ApprovalRequestDetails,
): ApprovalRequestDetails {
  switch (details.kind) {
    case 'command':
      return {
        kind: 'command',
        command: details.command,
        ...(details.cwd !== undefined ? { cwd: details.cwd } : {}),
        ...(details.reason !== undefined ? { reason: details.reason } : {}),
      };
    case 'file-write':
      return {
        kind: 'file-write',
        ...(details.path !== undefined ? { path: details.path } : {}),
        ...(details.displayPath !== undefined
          ? { displayPath: details.displayPath }
          : {}),
        ...(details.change !== undefined
          ? { change: sanitizePairedApprovalFileChange(details.change) }
          : {}),
        ...(details.reason !== undefined ? { reason: details.reason } : {}),
        ...(details.itemId !== undefined ? { itemId: details.itemId } : {}),
      };
    case 'mcp':
      return {
        kind: 'mcp',
        server: details.server,
        tool: details.tool,
        ...(details.paramsDisplay !== undefined
          ? { paramsDisplay: details.paramsDisplay }
          : {}),
        ...(details.reason !== undefined ? { reason: details.reason } : {}),
        ...(details.connector !== undefined
          ? { connector: details.connector }
          : {}),
        ...(details.account !== undefined ? { account: details.account } : {}),
      };
    case 'network':
      return {
        kind: 'network',
        host: details.host,
        ...(details.reason !== undefined ? { reason: details.reason } : {}),
      };
    case 'tool':
      return {
        kind: 'tool',
        toolName: details.toolName,
        ...(details.path !== undefined ? { path: details.path } : {}),
        ...(details.displayPath !== undefined
          ? { displayPath: details.displayPath }
          : {}),
        ...(details.inputSummary !== undefined
          ? { inputSummary: details.inputSummary }
          : {}),
        ...(details.reason !== undefined ? { reason: details.reason } : {}),
        ...(details.presentation === 'app-action'
          ? { presentation: 'app-action' }
          : {}),
        ...pairedApprovalFacts(details.facts),
      };
    case 'browser-upload':
      return {
        kind: 'browser-upload',
        origin: details.origin,
        ...(details.topOrigin !== undefined
          ? { topOrigin: details.topOrigin }
          : {}),
        files: Array.isArray(details.files)
          ? details.files.map((file) => ({
              displayPath: file.displayPath,
              sizeBytes: file.sizeBytes,
            }))
          : [],
        ...(details.reason !== undefined ? { reason: details.reason } : {}),
      };
    case 'browser-file-request':
      return {
        kind: 'browser-file-request',
        origin: details.origin,
        ...(details.topOrigin !== undefined
          ? { topOrigin: details.topOrigin }
          : {}),
        ...(details.purpose !== undefined ? { purpose: details.purpose } : {}),
        multiple: details.multiple,
      };
    case 'agent-secret-use':
      return {
        kind: 'agent-secret-use',
        tool: details.tool,
        ...(details.command !== undefined ? { command: details.command } : {}),
        ...(details.cwd !== undefined ? { cwd: details.cwd } : {}),
        ...(details.path !== undefined ? { path: details.path } : {}),
        secretNames: Array.isArray(details.secretNames)
          ? [...details.secretNames]
          : [],
      };
  }
}

function sanitizePairedApprovalRuleTarget(
  target: ApprovalRuleTarget,
): ApprovalRuleTarget {
  switch (target.kind) {
    case 'command':
      return { kind: 'command', pattern: target.pattern };
    case 'file-write':
      return { kind: 'file-write', path: target.path };
    case 'mcp':
      return {
        kind: 'mcp',
        server: target.server,
        ...(target.tool !== undefined ? { tool: target.tool } : {}),
      };
    case 'network':
      return { kind: 'network', host: target.host };
    case 'tool':
      return { kind: 'tool', toolName: target.toolName };
    case 'browser-upload':
      return {
        kind: 'browser-upload',
        origin: target.origin,
        ...(target.path !== undefined ? { path: target.path } : {}),
      };
  }
}

function sanitizePairedSecretInputPrompt(
  prompt: SecretInputApprovalPrompt,
): SecretInputApprovalPrompt {
  return {
    kind: prompt.kind,
    bindingId: prompt.bindingId,
    label: prompt.label,
  };
}

function qualifyPendingApproval(
  deviceId: string,
  approval: PersistedPendingApproval,
): PersistedPendingApproval {
  return {
    requestId: qualifyPairedId(deviceId, approval.requestId),
    chatId: qualifyPairedId(deviceId, approval.chatId),
    event: qualifyApprovalRequestEvent(deviceId, approval.event),
  };
}

function copyOwnTabField<K extends keyof PersistedChatTab>(
  source: PersistedChatTab,
  target: PersistedChatTab,
  key: K,
): void {
  if (Object.prototype.hasOwnProperty.call(source, key)) {
    target[key] = source[key];
  }
}

function copyOwnPatchField<K extends keyof ChatTabMetadataPatch>(
  source: ChatTabMetadataPatch,
  target: ChatTabMetadataPatch,
  key: K,
): void {
  if (Object.prototype.hasOwnProperty.call(source, key)) {
    target[key] = source[key];
  }
}

/**
 * A paired chat's delivery list (CAN-8532), with only what its rows show and
 * its actions name. That computer's attachment paths, hidden context, sender
 * provenance, settings and session targets stay there, and a delegation's
 * delivery to its parent never crosses.
 */
function sanitizePairedInputDelivery(value: unknown): InputLedger | undefined {
  if (!isInputLedger(value)) return undefined;
  const rows = value.rows.filter(
    (row) =>
      !isInternalChatRequest(row.payload) &&
      !row.attempts.some(
        (attempt) =>
          attempt.payloadSnapshot !== undefined &&
          isInternalChatRequest(attempt.payloadSnapshot),
      ),
  );
  return {
    version: 1,
    epoch: value.epoch,
    rows: rows.map(({ payload, ...row }) => ({
      id: row.id,
      revision: row.revision,
      createdAt: row.createdAt,
      state: row.state,
      text: row.text,
      settingsKey: '',
      ...(row.currentAttemptId !== undefined
        ? { currentAttemptId: row.currentAttemptId }
        : {}),
      ...(row.draft !== undefined ? { draft: row.draft } : {}),
      ...(row.editResubmits !== undefined
        ? { editResubmits: row.editResubmits }
        : {}),
      ...(row.reason !== undefined ? { reason: row.reason } : {}),
      ...(row.dismissedAt !== undefined
        ? { dismissedAt: row.dismissedAt }
        : {}),
      ...(row.notDelivered !== undefined
        ? { notDelivered: { ...row.notDelivered } }
        : {}),
      // What marks it stays there; only the answer crosses.
      ...(isHostOnlyInputRequest(payload) ? { hostOnly: true as const } : {}),
      // The open editor's session (CAN-8815), only as that computer's guard
      // issued it.
      ...(isDeliveryEditToken(row.editToken)
        ? { editToken: row.editToken }
        : {}),
      payload: {
        projectId: payload.projectId,
        worktreeId: payload.worktreeId,
        chatId: payload.chatId,
        userMessageId: payload.userMessageId,
        text: payload.text,
        ...(payload.agentSent !== undefined
          ? { agentSent: payload.agentSent }
          : {}),
        ...(payload.watcherFired !== undefined
          ? { watcherFired: payload.watcherFired }
          : {}),
        ...(payload.asyncQuestionId !== undefined
          ? { asyncQuestionId: payload.asyncQuestionId }
          : {}),
        ...(payload.initiationSource !== undefined
          ? { initiationSource: payload.initiationSource }
          : {}),
        // Read as text where it's classified; anything else stays there.
        ...(typeof payload.automationName === 'string'
          ? { automationName: payload.automationName }
          : {}),
        // The count shows; the paths are that computer's.
        ...(payload.attachmentPaths?.length
          ? { attachmentPaths: payload.attachmentPaths.map(() => '') }
          : {}),
      },
      attempts: row.attempts.map((attempt) => ({
        id: attempt.id,
        generation: attempt.generation,
        provider: attempt.provider,
        createdAt: attempt.createdAt,
      })),
    })),
  };
}

/**
 * The plan card's fields from another computer (CAN-8569), each parsed: a
 * waiting plan's text, source and review mode only, its request, the
 * tracked plan's id, source and review, and whether a proposal is
 * outstanding. With them the chat's `interfaceMode`, which says whether that
 * computer runs it in a Claude Code terminal.
 */
type PairedPlanFields = Pick<
  PersistedChatTab,
  | 'pendingPlanExit'
  | 'pendingPlanExitRequestId'
  | 'trackedPlanId'
  | 'trackedPlanSource'
  | 'trackedPlanReviewStatus'
  | 'hasOutstandingProposal'
  | 'interfaceMode'
>;

const PAIRED_PLAN_KEYS = [
  'pendingPlanExit',
  'pendingPlanExitRequestId',
  'trackedPlanId',
  'trackedPlanSource',
  'trackedPlanReviewStatus',
  'hasOutstandingProposal',
  'interfaceMode',
] as const satisfies readonly (keyof PairedPlanFields)[];

const PAIRED_PLAN_PROVIDERS = [
  'claude',
  'codex',
  'ollama',
  'cursor',
  'opencode',
  'copilot',
  'antigravity',
] as const;
const PAIRED_TRACKED_PLAN_SOURCES = [
  ...PAIRED_PLAN_PROVIDERS,
  'pipeline',
  'imported',
  'detected',
] as const;
const PAIRED_PLAN_REVIEW_STATUSES = [
  'pending',
  'approved',
  'dismissed',
] as const;
const PAIRED_INTERFACE_MODES = ['canopy', 'claude-code', 'auto'] as const;
/** The longest waiting plan text this window keeps from another computer. */
const PAIRED_PLAN_TEXT_LIMIT = 1_000_000;

function oneOf<T>(values: readonly T[], value: unknown): T | undefined {
  return values.find((entry) => entry === value);
}

function isPairedIdText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

/**
 * An id from that computer (a plan's or a session's), scoped to it. One that can't carry a scope (with `:` or `/`, such as an imported
 * plan's) is left out, never kept unscoped (CAN-8739).
 */
function scopedPairedId(deviceId: string, value: unknown): string | undefined {
  return isPairedIdText(value) && !/[:/]/.test(value)
    ? qualifyPairedId(deviceId, value)
    : undefined;
}

function pairedPlanFields(
  deviceId: string,
  value: Record<string, unknown>,
): PairedPlanFields {
  const fields: PairedPlanFields = {};
  const exit = value.pendingPlanExit;
  if (isPlainRecord(exit)) {
    const plan: Record<string, unknown> = {};
    if (
      typeof exit.plan === 'string' &&
      exit.plan.length <= PAIRED_PLAN_TEXT_LIMIT
    )
      plan.plan = exit.plan;
    const provider = oneOf(PAIRED_PLAN_PROVIDERS, exit.source);
    if (provider !== undefined) plan.source = provider;
    if (exit.reviewMode === 'proposal' || exit.reviewMode === 'manual')
      plan.reviewMode = exit.reviewMode;
    fields.pendingPlanExit = plan;
  }
  // Scoped to that computer, like its other ids, so its plan never answers
  // to a local plan's request or tracked plan (CAN-8739).
  const requestId = scopedPairedId(deviceId, value.pendingPlanExitRequestId);
  if (requestId !== undefined) fields.pendingPlanExitRequestId = requestId;
  const trackedPlanId = scopedPairedId(deviceId, value.trackedPlanId);
  if (trackedPlanId !== undefined) fields.trackedPlanId = trackedPlanId;
  const source = oneOf(PAIRED_TRACKED_PLAN_SOURCES, value.trackedPlanSource);
  if (source !== undefined) fields.trackedPlanSource = source;
  const review = oneOf(
    PAIRED_PLAN_REVIEW_STATUSES,
    value.trackedPlanReviewStatus,
  );
  if (review !== undefined) fields.trackedPlanReviewStatus = review;
  if (typeof value.hasOutstandingProposal === 'boolean')
    fields.hasOutstandingProposal = value.hasOutstandingProposal;
  const mode = oneOf(PAIRED_INTERFACE_MODES, value.interfaceMode);
  if (mode !== undefined) fields.interfaceMode = mode;
  return fields;
}

/**
 * Rebuilds a peer-supplied tab.metadata_patched payload from an explicit
 * allowlist of mutable tab fields so identity keys like `id` and host-only
 * fields can never overwrite local tab state.
 */
function sanitizePairedTabMetadataPatch(
  deviceId: string,
  patch: ChatTabMetadataPatch,
): ChatTabMetadataPatch {
  const sanitized: ChatTabMetadataPatch = {};
  copyOwnPatchField(patch, sanitized, 'title');
  copyOwnPatchField(patch, sanitized, 'customTitle');
  copyOwnPatchField(patch, sanitized, 'automaticTitleState');
  copyOwnPatchField(patch, sanitized, 'description');
  copyOwnPatchField(patch, sanitized, 'pinned');
  copyOwnPatchField(patch, sanitized, 'unread');
  copyOwnPatchField(patch, sanitized, 'unreadMarkedManually');
  // The marker this window's acknowledgement names (CAN-7866).
  if (isPairedRevision(patch.markerRevision))
    sanitized.markerRevision = patch.markerRevision;
  copyOwnPatchField(patch, sanitized, 'planMode');
  copyOwnPatchField(patch, sanitized, 'approvalMode');
  copyOwnPatchField(patch, sanitized, 'thinkingLevel');
  copyOwnPatchField(patch, sanitized, 'modelConfig');
  copyOwnPatchField(patch, sanitized, 'codexFastModeEnabled');
  copyOwnPatchField(patch, sanitized, 'model');
  copyOwnPatchField(patch, sanitized, 'modelSelectionMode');
  copyOwnPatchField(patch, sanitized, 'providerType');
  copyOwnPatchField(patch, sanitized, 'executionHarness');
  copyOwnPatchField(patch, sanitized, 'capturedHarness');
  copyOwnPatchField(patch, sanitized, 'autoRoutedModels');
  copyOwnPatchField(patch, sanitized, 'usage');
  if (patch.transcript !== undefined && patch.transcript !== null) {
    sanitized.transcript = sanitizePairedTranscriptDescriptor(patch.transcript);
  } else {
    copyOwnPatchField(patch, sanitized, 'transcript');
  }
  copyOwnPatchField(patch, sanitized, 'transcriptLoaded');
  copyOwnPatchField(patch, sanitized, 'transcriptWindow');
  if (
    sanitized.transcriptWindow !== undefined &&
    sanitized.transcriptWindow !== null
  ) {
    sanitized.transcriptWindow = sanitizePairedTranscriptWindow(
      deviceId,
      sanitized.transcriptWindow,
    );
  }
  copyOwnPatchField(patch, sanitized, 'turnEnds');
  copyOwnPatchField(patch, sanitized, 'unacceptedTurnEnds');
  copyOwnPatchField(patch, sanitized, 'interruptedTurns');
  copyOwnPatchField(patch, sanitized, 'lastAcceptedUserMessageId');
  copyOwnPatchField(patch, sanitized, 'latestRevisionNumber');
  if (patch.inputDelivery === null) sanitized.inputDelivery = null;
  else {
    const inputDelivery = sanitizePairedInputDelivery(patch.inputDelivery);
    if (inputDelivery !== undefined) sanitized.inputDelivery = inputDelivery;
  }
  if (isPlainRecord(patch)) {
    Object.assign(sanitized, pairedPlanFields(deviceId, patch));
    // A cleared field stays cleared, so a resolved plan's card goes away.
    for (const key of PAIRED_PLAN_KEYS)
      if (patch[key] === null) sanitized[key] = null;
    // A plan id left out clears the one this window holds (CAN-8739).
    for (const key of ['pendingPlanExitRequestId', 'trackedPlanId'] as const)
      if (typeof patch[key] === 'string' && sanitized[key] === undefined)
        sanitized[key] = null;
  }
  return sanitized;
}

/**
 * Rebuilds a peer-supplied tab from an explicit allowlist of keys rendered by
 * the paired view. Host-only metadata (turnDiffs, filePath, plan recovery,
 * workflow carry, drafts) and any unknown peer fields are dropped by default.
 */
const PAIRED_TAB_PASSTHROUGH_KEYS = [
  'customTitle',
  'automaticTitleState',
  'description',
  'pinned',
  'unread',
  'unreadMarkedManually',
  'readOnly',
  'planMode',
  'approvalMode',
  'thinkingLevel',
  'modelConfig',
  'codexFastModeEnabled',
  'model',
  'modelSelectionMode',
  'providerType',
  'executionHarness',
  'capturedHarness',
  'autoRoutedModels',
  'usage',
  'agentUsage',
  'transcriptLoaded',
  'turnEnds',
  'unacceptedTurnEnds',
  'interruptedTurns',
  'lastAcceptedUserMessageId',
  'latestRevisionNumber',
] as const satisfies readonly (keyof PersistedChatTab)[];

export function qualifyPersistedTab(
  deviceId: string,
  tab: PersistedChatTab,
): PersistedChatTab {
  const transcriptWindow = sanitizePairedTranscriptWindow(
    deviceId,
    tab.transcriptWindow,
  );
  const qualified: PersistedChatTab = {
    id: qualifyPairedId(deviceId, tab.id),
    title: tab.title,
    messages: tab.messages.map((message) =>
      sanitizePairedMessage(deviceId, message),
    ),
    createdAt: tab.createdAt,
  };
  if (tab.kind === 'chat') {
    qualified.kind = 'chat';
  }
  if (tab.transcript !== undefined) {
    qualified.transcript = sanitizePairedTranscriptDescriptor(tab.transcript);
  }
  if (transcriptWindow !== undefined) {
    qualified.transcriptWindow = transcriptWindow;
  }
  if (isPairedRevision(tab.markerRevision)) {
    qualified.markerRevision = tab.markerRevision;
  }
  for (const key of PAIRED_TAB_PASSTHROUGH_KEYS) {
    copyOwnTabField(tab, qualified, key);
  }
  const inputDelivery = sanitizePairedInputDelivery(tab.inputDelivery);
  if (inputDelivery !== undefined) qualified.inputDelivery = inputDelivery;
  if (isPlainRecord(tab))
    Object.assign(qualified, pairedPlanFields(deviceId, tab));
  return qualified;
}

function isPairedChatTab(tab: PersistedChatTab): boolean {
  return tab.kind === undefined || tab.kind === 'chat';
}

export function qualifyTabsFile(
  deviceId: string,
  tabsFile: ChatTabsFile,
): ChatTabsFile {
  const tabs = tabsFile.tabs
    .filter(isPairedChatTab)
    .map((tab) => qualifyPersistedTab(deviceId, tab));
  const keptTabIds = new Set(tabs.map((tab) => tab.id));
  const qualifiedActive = qualifyPairedId(deviceId, tabsFile.activeTabId);
  const activeTabId = keptTabIds.has(qualifiedActive)
    ? qualifiedActive
    : (tabs[0]?.id ?? '');
  const qualifiedEditable =
    tabsFile.lastActiveEditableChatId !== undefined
      ? qualifyPairedId(deviceId, tabsFile.lastActiveEditableChatId)
      : undefined;
  const lastActiveEditableChatId =
    qualifiedEditable !== undefined
      ? keptTabIds.has(qualifiedEditable)
        ? qualifiedEditable
        : tabs[0]?.id
      : undefined;
  const qualified: ChatTabsFile = {
    version: tabsFile.version,
    tabs,
    activeTabId,
  };
  if (tabsFile.revision !== undefined) qualified.revision = tabsFile.revision;
  if (lastActiveEditableChatId !== undefined) {
    qualified.lastActiveEditableChatId = lastActiveEditableChatId;
  }
  if (tabsFile.lastActiveChatProvider !== undefined) {
    qualified.lastActiveChatProvider = tabsFile.lastActiveChatProvider;
  }
  if (tabsFile.pendingQuestions !== undefined) {
    qualified.pendingQuestions = tabsFile.pendingQuestions.map((question) =>
      qualifyPendingQuestion(deviceId, question),
    );
  }
  if (tabsFile.pendingApprovals !== undefined) {
    qualified.pendingApprovals = tabsFile.pendingApprovals.map((approval) =>
      qualifyPendingApproval(deviceId, approval),
    );
  }
  return qualified;
}

export function qualifyQueueUpdatedEvent(
  deviceId: string,
  event: ChatQueueUpdatedEvent,
): ChatQueueUpdatedEvent {
  const qualified: ChatQueueUpdatedEvent = {
    projectId: qualifyPairedId(deviceId, event.projectId),
    worktreeId: qualifyPairedId(deviceId, event.worktreeId),
    chatId: qualifyPairedId(deviceId, event.chatId),
    queue: event.queue.map(sanitizePairedQueuedMessage),
  };
  if (Array.isArray(event.waitingDelegationIds)) {
    qualified.waitingDelegationIds = event.waitingDelegationIds
      .filter((id): id is string => typeof id === 'string')
      .map((id) => qualifyPairedId(deviceId, id));
  }
  if (event.restartHeldByBackgroundWork === true) {
    qualified.restartHeldByBackgroundWork = true;
  }
  return qualified;
}

const PAIRED_ARCHIVE_SUMMARY_OPTIONAL_KEYS = [
  'customTitle',
  'description',
  'providerType',
  'model',
  'archived',
] as const satisfies readonly (keyof ArchivedChatSummary)[];

function qualifyArchivedChatSummary(
  deviceId: string,
  archive: ArchivedChatSummary,
): ArchivedChatSummary {
  const qualified: ArchivedChatSummary = {
    chatId: qualifyPairedId(deviceId, archive.chatId),
    title: archive.title,
    turnCount: archive.turnCount,
    archivedAt: archive.archivedAt,
    createdAt: archive.createdAt,
    restorable: archive.restorable,
    unread: archive.unread,
  };
  for (const key of PAIRED_ARCHIVE_SUMMARY_OPTIONAL_KEYS) {
    copyOwnField(archive, qualified, key);
  }
  return qualified;
}

export function qualifyChatStateSnapshot(
  deviceId: string,
  snapshot: ChatStateSnapshot,
): ChatStateSnapshot {
  const runtimeByChatId: Record<string, ChatRuntimeState> = {};
  for (const [chatId, runtime] of Object.entries(snapshot.runtimeByChatId)) {
    runtimeByChatId[qualifyPairedId(deviceId, chatId)] =
      sanitizePairedRuntimeState(runtime, deviceId);
  }
  const qualified: ChatStateSnapshot = {
    schemaVersion: snapshot.schemaVersion,
    projectId: qualifyPairedId(deviceId, snapshot.projectId),
    worktreeId: qualifyPairedId(deviceId, snapshot.worktreeId),
    revision: snapshot.revision,
    tabsFile: qualifyTabsFile(deviceId, snapshot.tabsFile),
    archives: Array.isArray(snapshot.archives)
      ? snapshot.archives.map((archive) =>
          qualifyArchivedChatSummary(deviceId, archive),
        )
      : [],
    runtimeByChatId,
    queue: snapshot.queue.map((entry) =>
      qualifyQueueUpdatedEvent(deviceId, entry),
    ),
  };
  if (snapshot.recoveryError !== undefined) {
    qualified.recoveryError = snapshot.recoveryError;
  }
  return qualified;
}

export function qualifyChatStateChange(
  deviceId: string,
  change: ChatStateChange,
): ChatStateChange | null {
  switch (change.type) {
    case 'message.upserted':
      return {
        type: 'message.upserted',
        chatId: qualifyPairedId(deviceId, change.chatId),
        message: sanitizePairedMessage(deviceId, change.message),
        ...(change.afterMessageId !== undefined
          ? { afterMessageId: change.afterMessageId }
          : {}),
      };
    case 'messages.replaced':
      return {
        type: 'messages.replaced',
        chatId: qualifyPairedId(deviceId, change.chatId),
        messages: change.messages.map((message) =>
          sanitizePairedMessage(deviceId, message),
        ),
        removedMessageIds: Array.isArray(change.removedMessageIds)
          ? [...change.removedMessageIds]
          : [],
      };
    case 'runtime.patched':
      return {
        type: 'runtime.patched',
        chatId: qualifyPairedId(deviceId, change.chatId),
        runtime: sanitizePairedRuntimeState(change.runtime, deviceId),
      };
    case 'delegation.card_state_updated': {
      // One that can't cross whole is left out, never thrown on, so the rest
      // of the commit still arrives and the card keeps what it showed.
      const chatId = scopedPairedId(deviceId, change.chatId);
      const delegationId = scopedPairedId(deviceId, change.delegationId);
      const cardState = pairedCardState(deviceId, change.cardState);
      if (
        chatId === undefined ||
        delegationId === undefined ||
        cardState === undefined ||
        !isPairedRevision(change.runGeneration) ||
        !isPairedRevision(change.cardRevision) ||
        !isPairedRevision(change.streamRevision)
      )
        return null;
      return {
        type: 'delegation.card_state_updated',
        chatId,
        delegationId,
        runGeneration: change.runGeneration,
        cardRevision: change.cardRevision,
        streamRevision: change.streamRevision,
        cardState,
      };
    }
    case 'transcript.updated':
      return {
        type: 'transcript.updated',
        chatId: qualifyPairedId(deviceId, change.chatId),
        transcript: sanitizePairedTranscriptDescriptor(change.transcript),
        reset: change.reset,
      };
    case 'message.removed':
      return {
        type: 'message.removed',
        chatId: qualifyPairedId(deviceId, change.chatId),
        messageId: change.messageId,
      };
    case 'messages.omitted':
      return {
        type: 'messages.omitted',
        chatId: qualifyPairedId(deviceId, change.chatId),
      };
    case 'chat.initiated':
      return {
        type: 'chat.initiated',
        chatId: qualifyPairedId(deviceId, change.chatId),
        userMessageId: change.userMessageId,
        origin: change.origin,
        presentation: change.presentation,
        acceptedAt: change.acceptedAt,
      };
    case 'tab.upserted':
      return {
        type: 'tab.upserted',
        tab: qualifyPersistedTab(deviceId, change.tab),
      };
    case 'tab.removed':
      return {
        type: 'tab.removed',
        tabId: qualifyPairedId(deviceId, change.tabId),
      };
    case 'tab.metadata_patched':
      return {
        type: 'tab.metadata_patched',
        tabId: qualifyPairedId(deviceId, change.tabId),
        patch: sanitizePairedTabMetadataPatch(deviceId, change.patch),
      };
    case 'tab.order_changed':
      return {
        type: 'tab.order_changed',
        tabIds: change.tabIds.map((id) => qualifyPairedId(deviceId, id)),
      };
    case 'tab.active_changed':
      return {
        type: 'tab.active_changed',
        activeTabId: qualifyPairedId(deviceId, change.activeTabId),
        ...(change.lastActiveEditableChatId !== undefined
          ? {
              lastActiveEditableChatId: qualifyPairedId(
                deviceId,
                change.lastActiveEditableChatId,
              ),
            }
          : {}),
        ...(change.lastActiveChatProvider !== undefined
          ? { lastActiveChatProvider: change.lastActiveChatProvider }
          : {}),
      };
    case 'pending_question.upserted':
      return {
        type: 'pending_question.upserted',
        question: qualifyPendingQuestion(deviceId, change.question),
      };
    case 'pending_question.removed':
      return {
        type: 'pending_question.removed',
        requestId: qualifyPairedId(deviceId, change.requestId),
        chatId: qualifyPairedId(deviceId, change.chatId),
      };
    case 'archive.upserted':
      return {
        type: 'archive.upserted',
        archive: qualifyArchivedChatSummary(deviceId, change.archive),
      };
    case 'archive.removed':
      return {
        type: 'archive.removed',
        archiveEntryId: qualifyPairedId(deviceId, change.archiveEntryId),
        chatId: qualifyPairedId(deviceId, change.chatId),
      };
    case 'archive.read_state_changed':
      return {
        type: 'archive.read_state_changed',
        archiveEntryId: qualifyPairedId(deviceId, change.archiveEntryId),
        chatId: qualifyPairedId(deviceId, change.chatId),
        unread: change.unread,
      };
  }
}

const PAIRED_RECORD_TEXT_FIELDS = ['type', 'text', 'verbatim'] as const;
const PAIRED_RECORD_THINKING_FIELDS = ['type', 'text', 'thinking'] as const;
const PAIRED_RECORD_TOOL_USE_FIELDS = [
  'type',
  'id',
  'name',
  'input',
  'toolUseId',
  'toolName',
] as const;
const PAIRED_RECORD_TOOL_RESULT_FIELDS = [
  'type',
  'tool_use_id',
  'toolUseId',
  'toolName',
  'is_error',
  'isError',
  'outputTruncated',
  'interruption',
] as const;
const PAIRED_RECORD_TURN_TIMER_FIELDS = [
  'type',
  'turnId',
  'userMessageId',
  'startedAt',
  'pausedAt',
  'resumedAt',
  'accumulatedPausedDurationMs',
  'completedAt',
  'outcome',
] as const;

function sanitizePairedRecordBlock(deviceId: string, value: unknown): unknown {
  if (!isPlainRecord(value)) return makeUnsupportedPairedBlock();
  const blockType = typeof value.type === 'string' ? value.type : '';
  switch (blockType) {
    case 'text':
      return pickRecordFields(value, PAIRED_RECORD_TEXT_FIELDS);
    case 'thinking':
      return pickRecordFields(value, PAIRED_RECORD_THINKING_FIELDS);
    case 'image': {
      const out: Record<string, unknown> = { type: 'image', path: '' };
      if (typeof value.alt === 'string') out.alt = value.alt;
      if (typeof value.dataUrl === 'string') out.dataUrl = value.dataUrl;
      if (
        isPlainRecord(value.source) &&
        value.source.type === 'base64' &&
        typeof value.source.media_type === 'string' &&
        typeof value.source.data === 'string'
      ) {
        out.source = {
          type: 'base64',
          media_type: value.source.media_type,
          data: value.source.data,
        };
      }
      return out;
    }
    case 'tool_use': {
      const out = pickRecordFields(value, PAIRED_RECORD_TOOL_USE_FIELDS);
      if (
        isPlainRecord(value.display) &&
        typeof value.display.toolName === 'string' &&
        typeof value.display.input === 'string'
      ) {
        out.display = {
          toolName: value.display.toolName,
          input: value.display.input,
        };
      }
      return out;
    }
    case 'tool_result': {
      const out = pickRecordFields(value, PAIRED_RECORD_TOOL_RESULT_FIELDS);
      if (typeof value.output === 'string') {
        out.output = sanitizePairedWorkflowReceiptText(value.output);
      }
      if (value.content !== undefined) {
        out.content = sanitizePairedToolResultContent(deviceId, value.content);
      }
      return out;
    }
    case 'turn_timer': {
      const out = pickRecordFields(value, PAIRED_RECORD_TURN_TIMER_FIELDS);
      if (Array.isArray(value.pauseOwnerIds)) {
        out.pauseOwnerIds = value.pauseOwnerIds
          .filter((id): id is string => typeof id === 'string')
          .map((id) => qualifyPairedTimerPauseOwnerId(deviceId, id));
      }
      if (isPlainRecord(value.spawnedBy)) {
        out.spawnedBy = pickRecordFields(value.spawnedBy, [
          'taskId',
          'toolUseId',
          'event',
          'scheduled',
          'toolsLoaded',
          'peerMessage',
        ]);
      }
      return out;
    }
    case 'approval_resolution_info': {
      const mode = sanitizePairedApprovalMode(value.mode);
      if (
        mode === undefined ||
        value.resolvedBy !== 'mode-change' ||
        typeof value.timestamp !== 'number'
      ) {
        return makeUnsupportedPairedBlock();
      }
      const previousMode = sanitizePairedApprovalMode(value.previousMode);
      return {
        type: 'approval_resolution_info',
        timestamp: value.timestamp,
        resolvedBy: 'mode-change',
        mode,
        ...(previousMode !== undefined ? { previousMode } : {}),
        titles: Array.isArray(value.titles)
          ? value.titles.filter(
              (title): title is string => typeof title === 'string',
            )
          : [],
      };
    }
    // A live terminal sync's display-only markers, as a transcript's are
    // (CAN-8572): each from its typed fields, a compaction's session scoped.
    case 'compaction_info':
    case 'hook_info':
    case 'automation_info':
    case 'pending_setup_info':
    case 'claude_terminal_sync_warning':
    case 'account_proxy_switch':
    case 'rebase_resolution_info':
    case 'builtin_gh_chat_info': {
      const fields = PAIRED_DISPLAY_BLOCK_FIELDS[blockType] ?? {};
      if (!hasFieldTypes(value, fields)) return makeUnsupportedPairedBlock();
      const out = pickRecordFields(value, ['type', ...Object.keys(fields)]);
      if (blockType !== 'compaction_info' || value.sessionId === undefined)
        return out;
      const sessionId = scopedPairedId(deviceId, value.sessionId);
      return sessionId === undefined
        ? makeUnsupportedPairedBlock()
        : { ...out, sessionId };
    }
    default:
      return makeUnsupportedPairedBlock();
  }
}

const PAIRED_EVENT_MESSAGE_RECORD_FIELDS = [
  'id',
  'role',
  'timestamp',
  'inputMode',
  'hidden',
  'cancelled',
  'userMessageSource',
  'parentToolUseId',
  'parentBlockId',
  'codexThreadId',
  'codexTurnId',
  'claudeUuid',
  'text',
] as const;

function sanitizePairedEventMessageRecord(
  deviceId: string,
  value: Record<string, unknown>,
): Record<string, unknown> {
  const out = pickRecordFields(value, PAIRED_EVENT_MESSAGE_RECORD_FIELDS);
  if (Array.isArray(value.blocks)) {
    out.blocks = value.blocks.map((block) =>
      sanitizePairedRecordBlock(deviceId, block),
    );
  }
  if (Array.isArray(value.content)) {
    out.content = value.content.map((block) =>
      sanitizePairedRecordBlock(deviceId, block),
    );
  } else if (typeof value.content === 'string') {
    out.content = sanitizePairedWorkflowReceiptText(value.content);
  }
  return out;
}

const PAIRED_CODEX_ITEM_FIELDS = [
  'id',
  'type',
  'status',
  'text',
  'command',
  'exit_code',
  'server',
  'tool',
  'arguments',
  'error',
  'success',
  'changes',
] as const;

function sanitizePairedCodexItem(
  deviceId: string,
  item: Record<string, unknown>,
): Record<string, unknown> {
  const out = pickRecordFields(item, PAIRED_CODEX_ITEM_FIELDS);
  if (typeof item.aggregated_output === 'string') {
    out.aggregated_output = sanitizePairedWorkflowReceiptText(
      item.aggregated_output,
    );
  } else if (isWorkflowLaunchReceipt(JSON.stringify(item))) {
    out.aggregated_output = PAIRED_WORKFLOW_RECEIPT_PLACEHOLDER;
  }
  if (isPlainRecord(item.result)) {
    if (isWorkflowLaunchReceipt(JSON.stringify(item.result))) {
      out.result = {
        content: [{ type: 'text', text: PAIRED_WORKFLOW_RECEIPT_PLACEHOLDER }],
      };
    } else if (item.result.content !== undefined) {
      out.result = {
        content: sanitizePairedToolResultContent(deviceId, item.result.content),
      };
    }
  } else if (item.result !== undefined) {
    out.result = sanitizePairedToolResultContent(deviceId, item.result);
  }
  if (item.content_items !== undefined) {
    out.content_items = sanitizePairedToolResultContent(
      deviceId,
      item.content_items,
    );
  }
  return out;
}

const PAIRED_SDK_MESSAGE_FIELDS = [
  'id',
  'role',
  'model',
  'stop_reason',
  'usage',
  'timestamp',
] as const;

function sanitizePairedSdkMessage(
  deviceId: string,
  message: Record<string, unknown>,
): Record<string, unknown> {
  const out = pickRecordFields(message, PAIRED_SDK_MESSAGE_FIELDS);
  if (Array.isArray(message.content)) {
    out.content = message.content.map((block) =>
      sanitizePairedRecordBlock(deviceId, block),
    );
  }
  if (Array.isArray(message.blocks)) {
    out.blocks = message.blocks.map((block) =>
      sanitizePairedRecordBlock(deviceId, block),
    );
  }
  return out;
}

const PAIRED_CODEX_EVENT_FIELDS = [
  'type',
  'thread_id',
  'turn_id',
  'status',
  'usage',
  'error',
  'message',
  'delta',
] as const;

const PAIRED_STREAM_EVENT_FIELDS = ['type', 'index', 'delta', 'usage'] as const;

/**
 * Rebuilds live paired ChatEvent payloads from a per-event-type allowlist.
 * Drops turn_diff, claude_terminal_transcript_sync turnDiffs/transcriptPath,
 * peer filesystem paths, and any unknown event types or extra fields.
 */
function sanitizePairedEventData(deviceId: string, data: unknown): unknown {
  if (!isPlainRecord(data)) {
    return {};
  }
  const eventType = typeof data.type === 'string' ? data.type : '';
  switch (eventType) {
    case 'assistant':
    case 'user': {
      const out = pickRecordFields(data, [
        'type',
        'uuid',
        'parent_tool_use_id',
        'session_id',
        'isSynthetic',
      ]);
      if (isPlainRecord(data.message)) {
        out.message = sanitizePairedSdkMessage(deviceId, data.message);
      }
      return out;
    }
    case 'stream_event': {
      const out = pickRecordFields(data, ['type', 'parent_tool_use_id']);
      if (isPlainRecord(data.event)) {
        const inner = pickRecordFields(data.event, PAIRED_STREAM_EVENT_FIELDS);
        if (isPlainRecord(data.event.content_block)) {
          inner.content_block = sanitizePairedRecordBlock(
            deviceId,
            data.event.content_block,
          );
        }
        if (isPlainRecord(data.event.message)) {
          inner.message = sanitizePairedSdkMessage(
            deviceId,
            data.event.message,
          );
        }
        out.event = inner;
      }
      return out;
    }
    case 'codex': {
      const out: Record<string, unknown> = { type: 'codex' };
      if (isPlainRecord(data.event)) {
        const inner = pickRecordFields(data.event, PAIRED_CODEX_EVENT_FIELDS);
        if (isPlainRecord(data.event.item)) {
          inner.item = sanitizePairedCodexItem(deviceId, data.event.item);
        }
        out.event = inner;
      }
      return out;
    }
    case 'result':
      return pickRecordFields(data, [
        'type',
        'subtype',
        'is_error',
        'result',
        'errors',
        'duration_ms',
        'num_turns',
        'total_cost_usd',
        'usage',
        'modelUsage',
        'canopy_session_continues',
        'canopy_cancelled',
        'stop_reason',
        'terminal_reason',
      ]);
    case 'error':
      return pickRecordFields(data, [
        'type',
        'error',
        'message',
        'code',
        'canopy_cancelled',
      ]);
    case 'system':
      return pickRecordFields(data, [
        'type',
        'subtype',
        'session_id',
        'task_id',
        'tool_use_id',
        'status',
        'description',
        'summary',
        'is_backgrounded',
        'ambient',
        'task_type',
        'last_tool_name',
        'usage',
        // The stop the host writes at session end, which backs no row
        // (CAN-9401).
        'canopy_synthetic',
      ]);
    case 'claude_terminal_transcript_sync': {
      const out = pickRecordFields(data, [
        'type',
        'importedEventCount',
        'replayedFromStart',
        'title',
        'model',
        'thinkingLevel',
        'modelConfig',
        'approvalMode',
        'planMode',
      ]);
      if (Array.isArray(data.messages)) {
        out.messages = data.messages.map((item: unknown) =>
          isPlainRecord(item)
            ? sanitizePairedEventMessageRecord(deviceId, item)
            : makeUnsupportedPairedBlock(),
        );
      }
      return out;
    }
    case 'canopy_user_prompt':
    case 'canopy_user_prompt_accepted':
    case 'canopy_injected_prompt': {
      const out = pickRecordFields(data, [
        'type',
        'userMessageId',
        'text',
        'timestamp',
      ]);
      if (Array.isArray(data.messages)) {
        out.messages = data.messages.map((item: unknown) =>
          isPlainRecord(item)
            ? sanitizePairedEventMessageRecord(deviceId, item)
            : makeUnsupportedPairedBlock(),
        );
      }
      if (isPlainRecord(data.message)) {
        out.message = sanitizePairedEventMessageRecord(deviceId, data.message);
      }
      return out;
    }
    case 'text_delta':
    case 'thinking_delta':
      return pickRecordFields(data, ['type', 'text', 'delta', 'index']);
    case '':
      return pickRecordFields(data, ['delta', 'text']);
    default:
      return { type: 'paired_dropped_event' };
  }
}

export function qualifyChatStateChangedEvent(
  deviceId: string,
  event: ChatStateChangedEvent,
): ChatStateChangedEvent {
  const changes: ChatStateChange[] = [];
  for (const change of event.changes) {
    if (change.type === 'tab.upserted' && !isPairedChatTab(change.tab)) {
      continue;
    }
    const qualified = qualifyChatStateChange(deviceId, change);
    // Active tab selection on paired computers is window-local; keep the
    // commit revision continuous without letting the paired host steal this
    // controller window's selected chat or panel focus.
    if (qualified === null || qualified.type === 'tab.active_changed') continue;
    changes.push(qualified);
  }
  return {
    schemaVersion: event.schemaVersion,
    eventId: `computer-${deviceId}:${event.eventId}`,
    occurredAt: event.occurredAt,
    projectId: qualifyPairedId(deviceId, event.projectId),
    worktreeId: qualifyPairedId(deviceId, event.worktreeId),
    baseRevision: event.baseRevision,
    revision: event.revision,
    changes,
  };
}

export function qualifyChatEvent(
  deviceId: string,
  event: ChatEvent,
): ChatEvent {
  return {
    projectId: qualifyPairedId(deviceId, event.projectId),
    worktreeId: qualifyPairedId(deviceId, event.worktreeId),
    chatId: qualifyPairedId(deviceId, event.chatId),
    data: sanitizePairedEventData(deviceId, event.data),
  };
}

export function qualifyApprovalRequestEvent(
  deviceId: string,
  event: ApprovalRequestEvent,
): ApprovalRequestEvent {
  const qualified: ApprovalRequestEvent = {
    requestId: qualifyPairedId(deviceId, event.requestId),
    projectId: qualifyPairedId(deviceId, event.projectId),
    worktreeId: qualifyPairedId(deviceId, event.worktreeId),
    chatId: qualifyPairedId(deviceId, event.chatId),
    provider: event.provider,
    title: event.title,
    details: sanitizePairedApprovalDetails(event.details),
  };
  if (event.secretInput !== undefined) {
    qualified.secretInput = sanitizePairedSecretInputPrompt(event.secretInput);
  }
  if (event.surface !== undefined) qualified.surface = event.surface;
  if (event.description !== undefined) {
    qualified.description = event.description;
  }
  if (event.suggestedTarget !== undefined) {
    qualified.suggestedTarget = sanitizePairedApprovalRuleTarget(
      event.suggestedTarget,
    );
  }
  if (event.toolUseId !== undefined) qualified.toolUseId = event.toolUseId;
  if (event.subagentId !== undefined) qualified.subagentId = event.subagentId;
  if (event.timerPauseOwnerId !== undefined) {
    qualified.timerPauseOwnerId = qualifyPairedTimerPauseOwnerId(
      deviceId,
      event.timerPauseOwnerId,
    );
  }
  if (event.policyRevision !== undefined) {
    qualified.policyRevision = event.policyRevision;
  }
  return qualified;
}

function sanitizePairedApprovalResolutionMessage(
  deviceId: string,
  message: PersistedChatMessage | undefined,
): PersistedChatMessage | undefined {
  if (
    !isPlainRecord(message) ||
    typeof message.id !== 'string' ||
    message.id.length === 0 ||
    message.role !== 'system' ||
    typeof message.timestamp !== 'number' ||
    !Array.isArray(message.blocks)
  ) {
    return undefined;
  }
  return sanitizePairedMessage(deviceId, message);
}

export function qualifyApprovalAutoResolvedEvent(
  deviceId: string,
  event: ApprovalAutoResolvedEvent,
): ApprovalAutoResolvedEvent {
  const resolutionMessage = sanitizePairedApprovalResolutionMessage(
    deviceId,
    event.resolutionMessage,
  );
  const qualified: ApprovalAutoResolvedEvent = {
    requestId: qualifyPairedId(deviceId, event.requestId),
    projectId: qualifyPairedId(deviceId, event.projectId),
    worktreeId: qualifyPairedId(deviceId, event.worktreeId),
    chatId: qualifyPairedId(deviceId, event.chatId),
    reason: event.reason,
    mode: event.mode,
  };
  if (event.previousMode !== undefined) {
    qualified.previousMode = event.previousMode;
  }
  if (resolutionMessage !== undefined) {
    qualified.resolutionMessage = resolutionMessage;
  }
  return qualified;
}

export function qualifyApprovalCancelledEvent(
  deviceId: string,
  event: { requestId: string },
): { requestId: string } {
  return { requestId: qualifyPairedId(deviceId, event.requestId) };
}

const PAIRED_ACTIVE_SESSION_OPTIONAL_KEYS = [
  'executionHarness',
  'model',
  'turnStartedAt',
  'turnElapsedMs',
  'activeBackgroundTaskCount',
  'lastEventType',
  'settingApplication',
  'turnSettings',
] as const satisfies readonly (keyof ChatActiveSessionInfo)[];

export function qualifyActiveSessions(
  deviceId: string,
  raw: ChatActiveSessions,
): ChatActiveSessions {
  const qualified: ChatActiveSessions = {
    activeChatIds: raw.activeChatIds.map((chatId) =>
      qualifyPairedId(deviceId, chatId),
    ),
  };
  if (Array.isArray(raw.sessions)) {
    qualified.sessions = raw.sessions.map((session) => {
      const sanitized: ChatActiveSessionInfo = {
        chatId: qualifyPairedId(deviceId, session.chatId),
        projectId: qualifyPairedId(deviceId, session.projectId),
        worktreeId: qualifyPairedId(deviceId, session.worktreeId),
        providerType: session.providerType,
        turnActive: session.turnActive,
        createdAt: session.createdAt,
        lastActivityAt: session.lastActivityAt,
        turnCount: session.turnCount,
        pendingMessageCount: session.pendingMessageCount,
      };
      for (const key of PAIRED_ACTIVE_SESSION_OPTIONAL_KEYS) {
        copyOwnField(session, sanitized, key);
      }
      return sanitized;
    });
  }
  return qualified;
}

const PAIRED_TRANSCRIPT_PAGE_REQUEST_OPTIONAL_KEYS = [
  'before',
  'transcriptRevision',
  'view',
  'turnId',
  'cursor',
] as const satisfies readonly (keyof ChatTranscriptPageRequest)[];

export function buildPairedTranscriptPageRequest(
  target: PairedDeviceTarget,
  req: ChatTranscriptPageRequest,
): ChatTranscriptPageRequest {
  const stripped: ChatTranscriptPageRequest = {
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    chatId: target.chatId,
  };
  for (const key of PAIRED_TRANSCRIPT_PAGE_REQUEST_OPTIONAL_KEYS) {
    copyOwnField(req, stripped, key);
  }
  return stripped;
}

export function generateOneWindowId(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }
  return `ow-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Builds the exact `chat:command` envelope allowed by `ONE_WINDOW_CHAT_COMMAND_FIELDS`
 * (`chat.send_message` with text only; no origin, no revision guards, no settings),
 * plus a request to steer the running turn when the send asked for one
 * (CAN-10289). Main leaves that out toward a computer that did not announce
 * `steerIntent`.
 */
export function buildOneWindowSendCommandEnvelope(input: {
  readonly target: PairedDeviceTarget;
  readonly text: string;
  readonly userMessageId?: string;
  readonly commandId?: string;
  readonly sendWhileRunning?: SendWhileRunning;
  readonly steerTurnId?: string;
}): PairedSendCommandEnvelope {
  const { target, text } = input;
  if (text.length === 0 || text.length > MAX_ONE_WINDOW_SEND_TEXT_LENGTH) {
    throw new Error('Message text must be between 1 and 200,000 characters.');
  }
  const userMessageId =
    input.userMessageId !== undefined && isHostedId(input.userMessageId)
      ? input.userMessageId
      : generateOneWindowId();
  const commandId =
    input.commandId !== undefined && isHostedId(input.commandId)
      ? input.commandId
      : generateOneWindowId();
  return {
    schemaVersion: 1,
    commandId,
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    command: {
      type: 'chat.send_message',
      chatId: target.chatId,
      userMessageId,
      text,
      // The one-window shape: an ID-sized turn id, or no request at all.
      ...(input.sendWhileRunning === 'steer' &&
      typeof input.steerTurnId === 'string' &&
      isHostedId(input.steerTurnId)
        ? { sendWhileRunning: 'steer', steerTurnId: input.steerTurnId }
        : {}),
    },
  };
}

/** The exact `chat.create_tab` the one-window allowlist takes (CAN-8567). */
export function buildOneWindowCreateChatEnvelope(
  target: PairedDeviceTarget,
): PairedCreateChatCommandEnvelope {
  return {
    schemaVersion: 1,
    commandId: generateOneWindowId(),
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    command: { type: 'chat.create_tab', tabId: target.chatId },
  };
}

/**
 * Builds the exact read or attention acknowledgement allowed by
 * `ONE_WINDOW_CHAT_COMMAND_FIELDS` (CAN-7866): the chat, and the marker and
 * committed transcript revisions this window saw of it, both required.
 */
export function buildOneWindowReadStateCommandEnvelope(input: {
  readonly target: PairedDeviceTarget;
  readonly type: PairedReadStateCommandType;
  readonly attentionVersion: number;
  readonly transcriptRevision: number;
}): PairedReadStateCommandEnvelope {
  if (
    !isPairedRevision(input.attentionVersion) ||
    !isPairedRevision(input.transcriptRevision)
  ) {
    throw new Error('Expected whole revisions for a read acknowledgement.');
  }
  return {
    schemaVersion: 1,
    commandId: generateOneWindowId(),
    projectId: input.target.projectId,
    worktreeId: input.target.worktreeId,
    command: {
      type: input.type,
      chatId: input.target.chatId,
      attentionVersion: input.attentionVersion,
      transcriptRevision: input.transcriptRevision,
    },
  };
}

/**
 * Builds the exact Mark as unread allowed by `ONE_WINDOW_CHAT_COMMAND_FIELDS`
 * (CAN-8515): the chat, as the person's own mark.
 */
export function buildOneWindowMarkUnreadCommandEnvelope(
  target: PairedDeviceTarget,
): PairedMarkUnreadCommandEnvelope {
  return {
    schemaVersion: 1,
    commandId: generateOneWindowId(),
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    command: { type: 'chat.mark_unread', chatId: target.chatId, manual: true },
  };
}

/**
 * Builds the exact `chat:cancel` request allowed by `ONE_WINDOW_REQUEST_FIELDS`
 * (every field required, naming the running turn by `expectedUserMessageId`).
 */
export function buildOneWindowCancelRequest(input: {
  readonly target: PairedDeviceTarget;
  readonly expectedUserMessageId: string;
}): PairedExactCancelRequest {
  if (!isHostedId(input.expectedUserMessageId)) {
    throw new Error('Expected a valid user message id to stop this turn.');
  }
  return {
    projectId: input.target.projectId,
    worktreeId: input.target.worktreeId,
    chatId: input.target.chatId,
    expectedUserMessageId: input.expectedUserMessageId,
  };
}

/**
 * The exact `chat:model-change` request `ONE_WINDOW_REQUEST_FIELDS` allows
 * (CAN-8345): the chat, the model and its harness. It never names the
 * harness lock, which the paired computer takes from its saved chat, or a
 * transcript notice; a move to another provider carries
 * `providerSwitchConfirmed` only when the person confirmed it here.
 */
export interface PairedModelChangeRequest {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly model: string;
  readonly executionHarness?: string;
  readonly providerSwitchConfirmed?: true;
}

export function buildOneWindowModelChangeRequest(input: {
  readonly target: PairedDeviceTarget;
  readonly model: string;
  readonly executionHarness?: string;
  readonly providerSwitchConfirmed: boolean;
}): PairedModelChangeRequest {
  if (!isHostedId(input.model)) {
    throw new Error('Expected a valid model id.');
  }
  if (
    input.executionHarness !== undefined &&
    !isHostedId(input.executionHarness)
  ) {
    throw new Error('Expected a valid harness id.');
  }
  return {
    projectId: input.target.projectId,
    worktreeId: input.target.worktreeId,
    chatId: input.target.chatId,
    model: input.model,
    ...(input.executionHarness === undefined
      ? {}
      : { executionHarness: input.executionHarness }),
    ...(input.providerSwitchConfirmed ? { providerSwitchConfirmed: true } : {}),
  };
}

/**
 * A paired plan approval in that computer's own ids (CAN-8739): the card's
 * request and tracked plan are scoped to the device that sent them.
 */
export function pairedPlanApprovalIds(
  deviceId: string,
  approval: ChatPlanReviewApproval,
): ChatPlanReviewApproval {
  const request = pairedComputerAddress(approval.requestId);
  const plan = pairedComputerAddress(approval.planId);
  if (request?.deviceId !== deviceId || plan?.deviceId !== deviceId)
    throw new Error('Expected paired-computer plan ids for the same device.');
  return { ...approval, requestId: request.localId, planId: plan.localId };
}

/** A paired tool approval's answer (CAN-8566), in that computer's ids. */
export interface PairedApprovalResponseRequest {
  readonly requestId: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly decision: {
    readonly behavior: 'allow' | 'deny';
    readonly scope: 'once';
    readonly message?: string;
    readonly stopTurn?: true;
  };
  readonly policyRevision?: number;
}

/**
 * Allow once or Deny (with its reason and stop) for one paired request.
 * Never a rule: its scope and target stay on that computer (CAN-8629). An
 * Allow names the revision of the card it answers.
 */
export function buildOneWindowApprovalResponse(input: {
  readonly target: PairedDeviceTarget;
  readonly requestId: string;
  readonly decision: ApprovalPromptDecision;
  readonly policyRevision: number | undefined;
}): PairedApprovalResponseRequest {
  const request = pairedComputerAddress(input.requestId);
  if (request === null || request.deviceId !== input.target.deviceId)
    throw new Error(
      'Expected a paired-computer request id for the same device.',
    );
  const { behavior, scope, target, message, stopTurn } = input.decision;
  if (scope !== 'once' || target !== undefined)
    throw new Error('Expected an answer for this request only.');
  if (behavior === 'allow' && input.policyRevision === undefined)
    throw new Error('Expected the revision of the approval it allows.');
  return {
    requestId: request.localId,
    projectId: input.target.projectId,
    worktreeId: input.target.worktreeId,
    chatId: input.target.chatId,
    decision:
      behavior === 'allow'
        ? { behavior, scope }
        : {
            behavior,
            scope,
            ...(message === undefined ? {} : { message }),
            ...(stopTurn === true ? { stopTurn: true } : {}),
          },
    ...(input.policyRevision === undefined
      ? {}
      : { policyRevision: input.policyRevision }),
  };
}

/**
 * A paired question's answer (CAN-8566) in that computer's ids, with only the
 * fields a hosted answer allows: never who answered, which that computer
 * stamps itself.
 */
export function buildOneWindowAnswerQuestionEnvelope(input: {
  readonly target: PairedDeviceTarget;
  readonly questionId: string;
  readonly answers: readonly McpQuestionAnswer[];
}): ChatCommandEnvelope {
  const question = pairedComputerAddress(input.questionId);
  if (question === null || question.deviceId !== input.target.deviceId)
    throw new Error(
      'Expected a paired-computer question id for the same device.',
    );
  const answers = input.answers.map(
    ({ questionId, question: text, selectedOptions, freeformText }) => ({
      ...(questionId === undefined ? {} : { questionId }),
      question: text,
      selectedOptions: [...selectedOptions],
      ...(freeformText === undefined ? {} : { freeformText }),
    }),
  );
  if (!isHostedAnswers(answers))
    throw new Error('These answers cannot be sent to the paired computer.');
  return {
    schemaVersion: 1,
    commandId: generateOneWindowId(),
    projectId: input.target.projectId,
    worktreeId: input.target.worktreeId,
    command: {
      type: 'chat.answer_question',
      chatId: input.target.chatId,
      questionId: question.localId,
      answers,
    },
  };
}

export type PairedModelSelectionPatchEnvelope = ChatCommandEnvelope<{
  type: 'chat.patch_tab_settings';
  tabId: string;
  patch: { modelSelectionMode: 'auto' | null };
}>;

/**
 * The `chat:command` settings patch `ONE_WINDOW_CHAT_COMMAND_FIELDS` allows
 * for Auto (CAN-8345): `modelSelectionMode` alone, 'auto' or null.
 */
export function buildOneWindowModelSelectionPatchEnvelope(input: {
  readonly target: PairedDeviceTarget;
  readonly mode: 'auto' | 'manual';
}): PairedModelSelectionPatchEnvelope {
  return {
    schemaVersion: 1,
    commandId: generateOneWindowId(),
    projectId: input.target.projectId,
    worktreeId: input.target.worktreeId,
    command: {
      type: 'chat.patch_tab_settings',
      tabId: input.target.chatId,
      patch: { modelSelectionMode: input.mode === 'auto' ? 'auto' : null },
    },
  };
}

/**
 * A paired chat's plugin choice in the hosted shape (CAN-8379): references
 * into that computer's own catalog, each with only its two ids.
 */
export interface PairedPluginSelections {
  collectionIds: string[];
  skillRefs: { sourceId: string; skillName: string }[];
  pluginRefs: { marketplaceId: string; pluginName: string }[];
  mcpServerRefs?: { serverId: string; configId: string }[];
}

export type PairedPluginSelectionsPatchEnvelope = ChatCommandEnvelope<{
  type: 'chat.patch_tab_settings';
  tabId: string;
  patch: { pluginSelections: PairedPluginSelections };
}>;

/** Each distinct `first` and `second` id pair, or null if one isn't a string. */
function idPairs(
  list: unknown,
  first: string,
  second: string,
): [string, string][] | null {
  if (!Array.isArray(list)) return null;
  const pairs = new Map<string, [string, string]>();
  for (const entry of list) {
    if (typeof entry !== 'object' || entry === null) return null;
    const a: unknown = Reflect.get(entry, first);
    const b: unknown = Reflect.get(entry, second);
    if (typeof a !== 'string' || typeof b !== 'string') return null;
    // Owner variants share their ids; the host restores each of them.
    pairs.set(`${a}\u0000${b}`, [a, b]);
  }
  return [...pairs.values()];
}

/**
 * A chat's plugin selections, from this window's picker or from that
 * computer's own chat, in the hosted shape (CAN-8379): each ref with only its
 * two ids, and legacy `bundleIds` folded into `collectionIds`. No owner,
 * try-it or MCP auth field is kept. Null when what is left isn't a hosted
 * selection, such as an id longer than a command may carry. No selection is
 * an empty one.
 */
export function pairedPluginSelections(
  value: unknown,
): PairedPluginSelections | null {
  if (value === undefined || value === null)
    return { collectionIds: [], skillRefs: [], pluginRefs: [] };
  if (typeof value !== 'object') return null;
  const field = (key: string): unknown => Reflect.get(value, key);
  const list = (key: string): unknown[] => {
    const entries = field(key);
    return Array.isArray(entries) ? entries : [];
  };
  const ids = [...list('collectionIds'), ...list('bundleIds')];
  const skills = idPairs(field('skillRefs') ?? [], 'sourceId', 'skillName');
  const plugins = idPairs(
    field('pluginRefs') ?? [],
    'marketplaceId',
    'pluginName',
  );
  const servers =
    field('mcpServerRefs') === undefined
      ? undefined
      : idPairs(field('mcpServerRefs'), 'serverId', 'configId');
  if (
    !ids.every((id): id is string => typeof id === 'string') ||
    skills === null ||
    plugins === null ||
    servers === null
  )
    return null;
  const selections: PairedPluginSelections = {
    collectionIds: Array.from(new Set(ids)),
    skillRefs: skills.map(([sourceId, skillName]) => ({ sourceId, skillName })),
    pluginRefs: plugins.map(([marketplaceId, pluginName]) => ({
      marketplaceId,
      pluginName,
    })),
    ...(servers === undefined
      ? {}
      : {
          mcpServerRefs: servers.map(([serverId, configId]) => ({
            serverId,
            configId,
          })),
        }),
  };
  return isHostedPluginSelections(selections) ? selections : null;
}

/**
 * The `chat:command` settings patch `ONE_WINDOW_CHAT_COMMAND_FIELDS` allows
 * for plugins (CAN-8379): the picker's choice in the hosted shape, so no
 * owner, try-it or legacy field reaches that computer. Null when it isn't a
 * hosted selection. That computer keeps its saved MCP auth routes.
 */
export function buildOneWindowPluginSelectionsPatchEnvelope(input: {
  readonly target: PairedDeviceTarget;
  readonly selections: RemoteControlChatTabPluginSelections;
}): PairedPluginSelectionsPatchEnvelope | null {
  const pluginSelections = pairedPluginSelections(input.selections);
  if (pluginSelections === null) return null;
  return {
    schemaVersion: 1,
    commandId: generateOneWindowId(),
    projectId: input.target.projectId,
    worktreeId: input.target.worktreeId,
    command: {
      type: 'chat.patch_tab_settings',
      tabId: input.target.chatId,
      patch: { pluginSelections },
    },
  };
}

/**
 * One thinking or speed setting from another computer's window (CAN-8142):
 * exactly one per patch, as the one-window allowlist requires.
 */
export type PairedChatModeSetting =
  | { readonly thinkingLevel: ThinkingLevel }
  | { readonly speed: CodexSpeed };

export type PairedModesPatchEnvelope = ChatCommandEnvelope<{
  type: 'chat.patch_tab_settings';
  tabId: string;
  patch: {
    modelConfig: { thinkingLevel: ThinkingLevel } | { speed: CodexSpeed };
  };
}>;

/**
 * The `chat:command` settings patch the one-window `modes` capability allows
 * (CAN-8142): a `modelConfig` of exactly one of thinking level or speed.
 */
export function buildOneWindowModesPatchEnvelope(input: {
  readonly target: PairedDeviceTarget;
  readonly setting: PairedChatModeSetting;
}): PairedModesPatchEnvelope {
  const { setting } = input;
  return {
    schemaVersion: 1,
    commandId: generateOneWindowId(),
    projectId: input.target.projectId,
    worktreeId: input.target.worktreeId,
    command: {
      type: 'chat.patch_tab_settings',
      tabId: input.target.chatId,
      patch: {
        modelConfig:
          'thinkingLevel' in setting
            ? { thinkingLevel: setting.thinkingLevel }
            : { speed: setting.speed },
      },
    },
  };
}

export function translateSendCommandResult(
  result: ChatCommandResult,
): ChatSendMessageResult {
  if (result.outcome === 'applied') return {};
  if (result.outcome === 'already_applied') {
    return { disposition: 'already_accepted' };
  }
  throw new Error(
    result.reason ?? 'The paired computer could not accept this message.',
  );
}
