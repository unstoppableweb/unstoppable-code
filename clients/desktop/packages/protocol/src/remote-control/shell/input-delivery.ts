import type { ProjectOwnerContext } from '../../preferences/types';
import { isUuid } from '../../uuid';

export interface ChatWatcherFiredInfo {
  kind: string;
  combinedWatchers?: Array<{
    kind: string;
    text: string;
  }>;
}

export interface ChatAgentSentPipelineSender {
  kind: 'pipeline';
  executionId?: string;
  pipelineId?: string;
  stepId?: string;
  automationId?: string;
}

export interface ChatAgentSentCloudChatSender {
  kind: 'cloud_chat';
  projectId: string;
  taskId: string;
  chatId: string;
}

export interface ChatAgentSentInfo {
  sender:
    | {
        kind: 'project';
        projectType: 'code' | 'cowork';
        projectId: string;
        taskId: string;
        chatId: string;
      }
    | {
        kind: 'bot';
        botId: string;
        taskId: string;
        chatId: string;
      }
    | ChatAgentSentPipelineSender
    | ChatAgentSentCloudChatSender;
  chatTitle: string;
  projectLabel: string;
  botName?: string;
}

export const AGENT_SENDER_OWNER_ID_MAX_LENGTH = 256;

export function isAgentSenderProjectOwner(
  value: unknown,
): value is ProjectOwnerContext {
  if (!isRecord(value)) return false;
  if (value.kind === 'personal') return true;
  return (
    value.kind === 'organization' &&
    typeof value.organizationId === 'string' &&
    value.organizationId.trim().length > 0 &&
    value.organizationId.length <= AGENT_SENDER_OWNER_ID_MAX_LENGTH &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f-\u009f]/.test(value.organizationId)
  );
}

export const AGENT_SENT_BOT_NAME_MAX_LENGTH = 256;

function parseAgentSentBotName(value: unknown): { botName?: string } {
  return typeof value === 'string' &&
    value.trim() !== '' &&
    value.length <= AGENT_SENT_BOT_NAME_MAX_LENGTH
    ? { botName: value }
    : {};
}

export const SEND_WHILE_RUNNING_CHOICES = ['steer', 'queue'] as const;
export type SendWhileRunning = (typeof SEND_WHILE_RUNNING_CHOICES)[number];

export function isSendWhileRunning(value: unknown): value is SendWhileRunning {
  return value === 'steer' || value === 'queue';
}

export const STEER_TURN_ID_MAX_LENGTH = 512;

export function isSteerTurnId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= STEER_TURN_ID_MAX_LENGTH
  );
}

export function resolveSendWhileRunning(
  value?: SendWhileRunning,
): SendWhileRunning {
  return value === undefined ? 'queue' : value;
}

export function resolveSendWhileRunningPreference(
  saved: unknown,
): SendWhileRunning {
  return isSendWhileRunning(saved) ? saved : 'steer';
}

export const CHAT_STEER_SETTINGS_CHANGE = {
  reason: 'settings_change',
  code: 'core.chat.steerSettingsChanged',
  message: 'Chat settings changed. This message will run on the next turn.',
} as const;

const PAYER_MISMATCH =
  'The chat showed My subscription when this message was sent, but this reply uses AI Credits.';

export const CHAT_STEER_PAYER_MISMATCH = {
  reason: 'payer_mismatch',
  code: 'core.chat.steerPayerMismatch',
  summary: PAYER_MISMATCH,
  message: `${PAYER_MISMATCH} The message stays in the queue and will use the chat's billing choice when it runs.`,
} as const;

export const CHAT_STEER_NOTICES = [
  CHAT_STEER_SETTINGS_CHANGE,
  CHAT_STEER_PAYER_MISMATCH,
] as const;
export type ChatSteerNotice = (typeof CHAT_STEER_NOTICES)[number];

export const CHAT_STEER_BLOCKED_REASONS = [
  'settings_change',
  'steer_unavailable',
] as const;
export type ChatSteerBlockedReason =
  (typeof CHAT_STEER_BLOCKED_REASONS)[number];

export function isChatSteerBlockedReason(
  value: unknown,
): value is ChatSteerBlockedReason {
  return (
    typeof value === 'string' &&
    CHAT_STEER_BLOCKED_REASONS.some((reason) => reason === value)
  );
}

const TYPED_STEER_PROVIDERS: ReadonlySet<string> = new Set(['claude', 'codex']);

export function isTypedSteerProvider(
  provider: ChatSteeringCapabilities['provider'] | undefined,
): boolean {
  return provider !== undefined && TYPED_STEER_PROVIDERS.has(provider);
}

export interface ChatSteeringCapabilities {
  provider: 'claude' | 'codex';
  generation: string;
  steer: boolean;
  withdraw: boolean;
  interrupt: boolean;
  steerBlockedReason?: ChatSteerBlockedReason;
}

export type ChatInputDeliveryFailureClass = 'timeout' | 'transport' | 'restart';

export const CHAT_INPUT_DELIVERY_FAILURES = {
  'delivery-deadline': {
    class: 'timeout',
    summary:
      'The provider did not confirm the message before the delivery deadline.',
  },
  'steer-timeout': {
    class: 'timeout',
    summary: 'The provider did not answer the steering request in time.',
  },
  'enqueue-failed': {
    class: 'transport',
    summary: 'The message could not be handed to the provider.',
  },
  'transport-error': {
    class: 'transport',
    summary: 'The provider request failed before the message was confirmed.',
  },
  'handoff-error': {
    class: 'transport',
    summary: 'Canopy could not hand the message to the provider.',
  },
  'duplicate-attempt': {
    class: 'transport',
    summary: 'This submission identity was already used.',
  },
  'session-ended': {
    class: 'restart',
    summary: 'The provider session ended before the message was confirmed.',
  },
  'process-exit': {
    class: 'restart',
    summary: 'The provider process exited before the message was confirmed.',
  },
  'host-restart': {
    class: 'restart',
    summary: 'Canopy restarted before the message was confirmed.',
  },
  stopped: {
    class: 'restart',
    summary: 'The turn was stopped before the message was confirmed.',
  },
} as const satisfies Record<
  string,
  { readonly class: ChatInputDeliveryFailureClass; readonly summary: string }
>;

export type ChatInputDeliveryFailureCode =
  keyof typeof CHAT_INPUT_DELIVERY_FAILURES;

export interface ChatInputDeliveryFailure {
  class: ChatInputDeliveryFailureClass;
  code: ChatInputDeliveryFailureCode;
  summary: string;
}

export const CHAT_SEND_STEERED_REASON = 'A steer delivered this message.';
export const CHAT_SEND_NOT_SAVED_REASON = 'The message was not saved.';
export const CHAT_SEND_KEY_REUSED_REASON =
  'This idempotency key was used with other parameters.';

export const CHAT_INPUT_REFUSALS = {
  'steering-unavailable': 'Steering is unavailable for this session.',
  'delivery-backlog': 'Too many messages are awaiting delivery confirmation.',
  'turn-ended': 'The turn ended before the message was taken.',
  'handoff-interrupted': 'The submission was interrupted before the handoff.',
  'not-correlated': 'The session cannot correlate this message.',
  'session-not-steerable': 'The active session no longer accepts steering.',
  'not-steerable': 'The active turn no longer accepts steering.',
  'no-active-turn': 'There is no active turn to steer.',
  'turn-id-mismatch': 'The active turn changed before the message arrived.',
  'compact-turn': 'A compaction turn cannot be steered.',
  'review-turn': 'A review turn cannot be steered.',
  'output-schema-mismatch': 'The active turn uses a different output schema.',
  'empty-expected-turn-id': 'The steering request named no active turn.',
  'empty-input': 'The steering request had no input.',
} as const satisfies Record<string, string>;

export type ChatInputRefusalCode = keyof typeof CHAT_INPUT_REFUSALS;

export interface ChatInputRefusal {
  code: ChatInputRefusalCode;
  summary: string;
}

const AGENT_SEND_REFUSALS: ReadonlyMap<string, string> = new Map([
  [
    'not_found',
    'The chat that sent this message, or this chat, is no longer available.',
  ],
  [
    'agent_origin_unavailable',
    'The chat that set up this workflow is no longer available.',
  ],
  ['owner_boundary', 'The sender and this chat have different owners.'],
  ['target_not_ready', "This chat wasn't ready to receive the message."],
  [
    'owner_context_unavailable',
    "The sender's access couldn't be checked. Its task may have been archived.",
  ],
  [
    'advisor_access_disabled',
    "The sender's project isn't allowed to message this chat.",
  ],
  ['authorization_conflict', 'The sender can no longer message this chat.'],
]);
const AGENT_SEND_REASON = /^agent_send:([^.\s]*)(?:\.\s+([^]+))?$/;

export function chatInputReasonText(
  reason: string | undefined,
): string | undefined {
  const refusal = reason === undefined ? null : AGENT_SEND_REASON.exec(reason);
  if (!refusal) return reason;
  const [, code = '', next] = refusal;
  const text =
    AGENT_SEND_REFUSALS.get(code) ??
    "The sender's message couldn't be verified.";
  return next ? `${text} ${next}` : text;
}

function isFailureCode(value: unknown): value is ChatInputDeliveryFailureCode {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(CHAT_INPUT_DELIVERY_FAILURES, value)
  );
}

function isRefusalCode(value: unknown): value is ChatInputRefusalCode {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(CHAT_INPUT_REFUSALS, value)
  );
}

export function chatInputDeliveryFailure(
  code: ChatInputDeliveryFailureCode,
): ChatInputDeliveryFailure {
  const entry = CHAT_INPUT_DELIVERY_FAILURES[code];
  return { class: entry.class, code, summary: entry.summary };
}

export function chatInputRefusal(code: ChatInputRefusalCode): ChatInputRefusal {
  return { code, summary: CHAT_INPUT_REFUSALS[code] };
}

export function readChatInputDeliveryFailure(
  value: unknown,
): ChatInputDeliveryFailure | undefined {
  if (typeof value !== 'object' || value === null || !('code' in value))
    return undefined;
  return isFailureCode(value.code)
    ? chatInputDeliveryFailure(value.code)
    : undefined;
}

export function readChatInputRefusal(
  value: unknown,
): ChatInputRefusal | undefined {
  if (typeof value !== 'object' || value === null || !('code' in value))
    return undefined;
  return isRefusalCode(value.code) ? chatInputRefusal(value.code) : undefined;
}

export type ChatInputAdmission =
  | { kind: 'accepted'; attemptId: string; providerTurnId?: string }
  | {
      kind: 'rejected' | 'unknown';
      attemptId: string;
      reason: string;
      fallback?: 'ordinary';
      refusal?: ChatInputRefusal;
      failure?: ChatInputDeliveryFailure;
    };

export type ChatInputWithdrawal =
  | { kind: 'withdrawn'; attemptId: string; evidenceId: string }
  | { kind: 'picked-up' | 'unsupported'; attemptId: string }
  | { kind: 'unconfirmed'; attemptId: string; reason: string };

export interface ChatInputDeliveryEvent {
  type: 'canopy_input_delivery';
  provider: 'claude' | 'codex';
  generation: string;
  attemptId: string;
  phase: 'accepted' | 'picked-up' | 'withdrawn' | 'completed' | 'unknown';
  providerTurnId?: string;
  itemId?: string;
  startsTurn?: boolean;
  userMessageId?: string;
  turnRootAccepted?: boolean;
  failure?: ChatInputDeliveryFailure;
}

export type ChatInputDeliveryState =
  | 'sending'
  | 'pending'
  | 'cancelling'
  | 'editing'
  | 'cancelled'
  | 'picked-up'
  | 'uncertain'
  | 'queued';

export interface ChatInputAttempt<Payload = unknown> {
  id: string;
  generation: string;
  provider: 'claude' | 'codex';
  createdAt: number;
  submittedText?: string;
  displayText?: string;
  payloadSnapshot?: Payload;
  admittedAt?: number;
  pickedUpAt?: number;
  withdrawnAt?: number;
  completedAt?: number;
  uncertainAt?: number;
  providerTurnId?: string;
  itemId?: string;
  rootUserMessageId?: string;
  queueId?: string;
  target?: { sessionId: string; turnId?: string };
  turnOutcome?: 'completed' | 'failed' | 'cancelled' | 'interrupted';
  turnSettledAt?: number;
}

export interface ChatInputDeliveryRow<Payload = { text: string }> {
  id: string;
  revision: number;
  createdAt: number;
  state: ChatInputDeliveryState;
  text: string;
  payload: Payload;
  settingsKey: string;
  origin?: 'desktop' | 'portal';
  attempts: ChatInputAttempt<Payload>[];
  currentAttemptId?: string;
  draft?: string;
  editResubmits?: boolean;
  queueIntent?: { commandId: string; epoch?: number; remote?: boolean };
  reason?: string;
  dismissedAt?: number;
  ordinaryContinuation?: { attemptId: string; epoch: number };
  ordinaryOnly?: true;
  hostOnly?: true;
  notDelivered?: { attemptId: string; at: number };
  editToken?: string;
  terminalPlan?: ChatInputDeliveryTerminalPlan;
}

export interface ChatInputDeliveryTerminalPlan {
  reviewRequestId?: string | null;
  planId: string;
  revisionNumber: number;
  retained: { bootId: string; leaseId: string; mainProcessId: string };
  claim?: { mainProcessId: string; leaseId: string; at: number };
  restore?: Record<string, unknown>;
}

export interface ChatInputDeliveryLedger<Payload = { text: string }> {
  version: 1;
  epoch: number;
  rows: ChatInputDeliveryRow<Payload>[];
}

export type ChatInputDeliveryAction =
  | 'dismiss'
  | 'cancel'
  | 'queue'
  | 'edit'
  | 'save-draft'
  | 'save'
  | 'resend'
  | 'resend-original'
  | 'close-editor';

export interface ChatInputDeliveryView {
  id: string;
  revision: number;
  state: ChatInputDeliveryState;
  text: string;
  draft?: string;
  editResubmits?: boolean;
  reason?: string;
  watcherFired?: ChatWatcherFiredInfo;
  agentSent?: ChatAgentSentInfo;
  attachmentCount: number;
  canWithdraw: boolean;
  notDelivered?: boolean;
  generated?: boolean;
  hostOnly?: true;
  editToken?: string;
}

export function isDeliveryEditToken(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && isUuid(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function parseChatWatcherFiredInfo(
  value: unknown,
): ChatWatcherFiredInfo | undefined {
  if (!isRecord(value) || typeof value.kind !== 'string') return undefined;
  if (value.combinedWatchers === undefined) return { kind: value.kind };
  if (!Array.isArray(value.combinedWatchers)) return undefined;
  const combinedWatchers: NonNullable<
    ChatWatcherFiredInfo['combinedWatchers']
  > = [];
  for (const watcher of value.combinedWatchers) {
    if (
      !isRecord(watcher) ||
      typeof watcher.kind !== 'string' ||
      typeof watcher.text !== 'string'
    )
      return undefined;
    combinedWatchers.push({ kind: watcher.kind, text: watcher.text });
  }
  return { kind: value.kind, combinedWatchers };
}

export function parseChatAgentSentInfo(
  value: unknown,
): ChatAgentSentInfo | undefined {
  if (
    !isRecord(value) ||
    !isRecord(value.sender) ||
    typeof value.chatTitle !== 'string' ||
    typeof value.projectLabel !== 'string'
  )
    return undefined;

  const sender = value.sender;
  if (sender.kind === 'project') {
    if (
      'botId' in sender ||
      (sender.projectType !== 'code' && sender.projectType !== 'cowork') ||
      !isNonBlankString(sender.projectId) ||
      !isNonBlankString(sender.taskId) ||
      !isNonBlankString(sender.chatId)
    )
      return undefined;
    return {
      sender: {
        kind: 'project',
        projectType: sender.projectType,
        projectId: sender.projectId,
        taskId: sender.taskId,
        chatId: sender.chatId,
      },
      chatTitle: value.chatTitle,
      projectLabel: value.projectLabel,
    };
  }

  if (sender.kind === 'bot') {
    if (
      'projectId' in sender ||
      'projectType' in sender ||
      !isNonBlankString(sender.botId) ||
      !isNonBlankString(sender.taskId) ||
      !isNonBlankString(sender.chatId)
    )
      return undefined;
    return {
      sender: {
        kind: 'bot',
        botId: sender.botId,
        taskId: sender.taskId,
        chatId: sender.chatId,
      },
      chatTitle: value.chatTitle,
      projectLabel: value.projectLabel,
      ...parseAgentSentBotName(value.botName),
    };
  }

  if (sender.kind === 'cloud_chat') {
    if (
      'botId' in sender ||
      'projectType' in sender ||
      !isNonBlankString(sender.projectId) ||
      !isNonBlankString(sender.taskId) ||
      !isNonBlankString(sender.chatId)
    )
      return undefined;
    return {
      sender: {
        kind: 'cloud_chat',
        projectId: sender.projectId,
        taskId: sender.taskId,
        chatId: sender.chatId,
      },
      chatTitle: value.chatTitle,
      projectLabel: value.projectLabel,
    };
  }

  if (sender.kind === 'pipeline') {
    const pipelineSender = parsePipelineSender(sender);
    if (!pipelineSender) return undefined;
    return {
      sender: pipelineSender,
      chatTitle: value.chatTitle,
      projectLabel: value.projectLabel,
    };
  }

  return undefined;
}

function parsePipelineSender(
  sender: Record<string, unknown>,
): ChatAgentSentPipelineSender | undefined {
  if (
    'projectId' in sender ||
    'projectType' in sender ||
    'botId' in sender ||
    'taskId' in sender ||
    'chatId' in sender
  )
    return undefined;
  const { executionId, pipelineId, stepId, automationId } = sender;
  const step =
    isNonBlankString(executionId) &&
    isNonBlankString(pipelineId) &&
    isNonBlankString(stepId)
      ? { executionId, pipelineId, stepId }
      : undefined;
  const namesStep =
    'executionId' in sender || 'pipelineId' in sender || 'stepId' in sender;
  const namesAutomation = 'automationId' in sender;
  if (
    (namesStep && !step) ||
    (namesAutomation && !isNonBlankString(automationId)) ||
    (!step && !namesAutomation)
  )
    return undefined;
  return {
    kind: 'pipeline',
    ...step,
    ...(isNonBlankString(automationId) ? { automationId } : {}),
  };
}

function isChatInputDeliveryState(
  value: unknown,
): value is ChatInputDeliveryState {
  switch (value) {
    case 'sending':
    case 'pending':
    case 'cancelling':
    case 'editing':
    case 'cancelled':
    case 'picked-up':
    case 'uncertain':
    case 'queued':
      return true;
    default:
      return false;
  }
}

export function parseInputDeliveryViews(
  value: unknown,
): ChatInputDeliveryView[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((candidate: unknown): candidate is ChatInputDeliveryView => {
      if (!isRecord(candidate)) return false;
      const row = candidate;
      return (
        typeof row.id === 'string' &&
        typeof row.text === 'string' &&
        typeof row.revision === 'number' &&
        Number.isSafeInteger(row.revision) &&
        row.revision > 0 &&
        isChatInputDeliveryState(row.state) &&
        typeof row.attachmentCount === 'number' &&
        Number.isSafeInteger(row.attachmentCount) &&
        row.attachmentCount >= 0 &&
        typeof row.canWithdraw === 'boolean' &&
        (row.draft === undefined || typeof row.draft === 'string') &&
        (row.reason === undefined || typeof row.reason === 'string') &&
        (row.editResubmits === undefined ||
          typeof row.editResubmits === 'boolean')
      );
    })
    .map((row) => {
      const agentSent = parseChatAgentSentInfo(row.agentSent);
      return {
        id: row.id,
        revision: row.revision,
        state: row.state,
        text: row.text,
        attachmentCount: row.attachmentCount,
        canWithdraw: row.canWithdraw,
        watcherFired: parseChatWatcherFiredInfo(row.watcherFired),
        ...(agentSent !== undefined ? { agentSent } : {}),
        ...(row.draft !== undefined ? { draft: row.draft } : {}),
        ...(row.reason !== undefined ? { reason: row.reason } : {}),
        ...(row.editResubmits !== undefined
          ? { editResubmits: row.editResubmits }
          : {}),
        ...(row.notDelivered === true ? { notDelivered: true } : {}),
        ...(row.generated === true ? { generated: true } : {}),
        ...(isDeliveryEditToken(row.editToken)
          ? { editToken: row.editToken }
          : {}),
      };
    });
}

export function parseSteeringCapabilities(
  value: unknown,
): ChatSteeringCapabilities | undefined {
  if (!isRecord(value)) return undefined;
  const data = value;
  if (
    (data.provider !== 'claude' && data.provider !== 'codex') ||
    typeof data.generation !== 'string' ||
    typeof data.steer !== 'boolean' ||
    typeof data.withdraw !== 'boolean' ||
    typeof data.interrupt !== 'boolean'
  )
    return undefined;
  return {
    provider: data.provider,
    generation: data.generation,
    steer: data.steer,
    withdraw: data.withdraw,
    interrupt: data.interrupt,
    ...(isChatSteerBlockedReason(data.steerBlockedReason)
      ? { steerBlockedReason: data.steerBlockedReason }
      : {}),
  };
}
