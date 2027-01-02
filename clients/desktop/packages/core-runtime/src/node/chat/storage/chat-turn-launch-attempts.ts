import type { ApprovalRule } from '@canopy/protocol/approval-policy';
import { z } from 'zod';
import type {
  McpQuestionAnswer,
  PersistedCommandReceipt,
} from '@canopy/agent-transcript/chat-state/types';
import { parseBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import {
  CoreChatAutomationGrantsSchema,
  CoreChatMessageSendAgentSendSchema,
  PairedSenderSchema,
  SpawnedBySchema,
  TrackedPlanImplementationInputSchema,
  VoiceBridgeIdentitySchema,
  WORKER_AGENT_HARNESSES,
  WORKER_AGENT_TURN_CREDENTIAL_ROUTES,
  type CoreChatAutomationGrants,
  type PairedSender,
  type SpawnedBy,
  type VoiceBridgeIdentity,
} from '@canopy/protocol/canopy-core';
import { isBotId } from '@canopy/protocol/chat-targets';
import {
  parseExternalAgentSender,
  type ExternalAgentSender,
} from '@canopy/protocol/remote-control/shell/external-agent-sender';
import {
  isAgentSenderProjectOwner,
  parseChatAgentSentInfo,
  type ChatAgentSentInfo,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import { isValidId } from '../../identifiers';
import { isRecord } from '../../type-guards';

export const CHAT_TURN_LAUNCH_ATTEMPTS_PER_SCOPE = 64;

export const CHAT_UNCLAIMED_ANSWERS_PER_SCOPE = 32;

export const CHAT_TURN_LAUNCH_ATTEMPT_STATES = [
  'admitted',
  'claimed',
  'accepted',
  'accept_failed',
  'rejected',
  'stopped',
  'parked',
  'ended',
] as const;

export const CHAT_TURN_RUN_OUTCOMES = [
  'completed',
  'failed',
  'cancelled',
  'interrupted',
] as const;

export type ChatTurnRunOutcome = (typeof CHAT_TURN_RUN_OUTCOMES)[number];

export type ChatTurnLaunchAttemptState =
  (typeof CHAT_TURN_LAUNCH_ATTEMPT_STATES)[number];

export type ChatTurnLaunchAttemptAgentSend = NonNullable<
  PersistedCommandReceipt['agentSend']
>;

export interface ChatTurnLaunchAttemptHiddenContext {
  readonly kind: 'canopy-watcher-event';
  readonly text: string;
}

const HIDDEN_CONTEXT_MAX = 200_000;

const QueuedPayerSchema = z.strictObject({
  payer: z.union([
    z.enum(WORKER_AGENT_TURN_CREDENTIAL_ROUTES),
    z.strictObject({
      unbilledProvider: z.union([
        z.enum(WORKER_AGENT_HARNESSES).exclude(['claude', 'codex']),
        z.literal('ollama'),
      ]),
    }),
  ]),
  owner: z.string().refine((owner) => parseWorkspaceContext(owner) !== null),
});

export type ChatTurnQueuedPayer = Readonly<z.infer<typeof QueuedPayerSchema>>;

const ToolsCheckWaitSchema = z.strictObject({
  failed: z.number().int().positive().optional(),
  noAppMs: z.number().int().nonnegative().optional(),
});
export type ChatTurnToolsCheckWait = Readonly<
  z.infer<typeof ToolsCheckWaitSchema>
>;

function isHiddenContext(
  value: unknown,
): value is ChatTurnLaunchAttemptHiddenContext {
  return (
    isRecord(value) &&
    Object.keys(value).length === 2 &&
    value.kind === 'canopy-watcher-event' &&
    typeof value.text === 'string' &&
    value.text.length > 0 &&
    value.text.length <= HIDDEN_CONTEXT_MAX
  );
}

export type ChatTurnLaunchAttemptOwner =
  | {
      readonly kind: 'personal';
      readonly signIn?: string;
    }
  | { readonly kind: 'organization'; readonly organizationId: string };

function isSentOwner(value: unknown): value is ChatTurnLaunchAttemptOwner {
  return (
    isRecord(value) &&
    ((value.kind === 'personal' &&
      (value.signIn === undefined || text(value.signIn))) ||
      (value.kind === 'organization' && isValidId(value.organizationId)))
  );
}

export interface ChatTurnLaunchAttemptProviderSession {
  readonly provider: 'claude' | 'codex';
  readonly id: string;
}

function isProviderSession(
  value: unknown,
): value is ChatTurnLaunchAttemptProviderSession {
  return (
    isRecord(value) &&
    (value.provider === 'claude' || value.provider === 'codex') &&
    text(value.id)
  );
}

export interface ChatTurnLaunchAttemptAgentSession {
  readonly provider: 'antigravity';
  readonly id: string;
}

type AttemptSession =
  | ChatTurnLaunchAttemptProviderSession
  | ChatTurnLaunchAttemptAgentSession;

function isAgentSession(
  value: unknown,
): value is ChatTurnLaunchAttemptAgentSession {
  return isRecord(value) && value.provider === 'antigravity' && text(value.id);
}

export const CHAT_TURN_WAKE_NAMESPACE_PREFIX = 'wake:';

export function isChatTurnWakeNamespace(eventNamespace: string): boolean {
  return eventNamespace.startsWith(CHAT_TURN_WAKE_NAMESPACE_PREFIX);
}

export interface ChatTurnLaunchAttemptWake {
  readonly afterTurnRunId: string;
  readonly providerTurnId: string;
  readonly cause?: SpawnedBy;
}

function isWake(value: unknown): value is ChatTurnLaunchAttemptWake {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.every((key) =>
      ['afterTurnRunId', 'providerTurnId', 'cause'].includes(key),
    ) &&
    text(value.afterTurnRunId) &&
    text(value.providerTurnId) &&
    (value.cause === undefined ||
      SpawnedBySchema.safeParse(value.cause).success)
  );
}

export interface ChatTurnLaunchAttemptAsyncAnswer {
  readonly questionId: string;
  readonly answers: McpQuestionAnswer[];
}

const asyncAnswerFacts = z.strictObject({
  questionId: z.string().min(1).max(512),
  answers: z
    .array(
      z.strictObject({
        questionId: z.string().optional(),
        question: z.string(),
        selectedOptions: z.array(z.string()),
        freeformText: z.string().optional(),
      }),
    )
    .min(1),
});

export interface ChatTurnLaunchAttemptGiven {
  readonly digest: string;
  readonly quotes?: readonly string[];
}

export const CHAT_TURN_DEVICE_STARTS = [
  'message',
  'plan',
  'full_window_plan',
] as const;

export type ChatTurnDeviceStart = (typeof CHAT_TURN_DEVICE_STARTS)[number];

export interface ChatTurnLaunchAttemptScheduledRun {
  readonly runId: string;
  readonly saved: string;
  readonly workflow: string;
}

export interface ChatTurnLaunchAttemptRecord {
  readonly scheduledRun?: ChatTurnLaunchAttemptScheduledRun;
  readonly attemptRef: string;
  readonly admissionGeneration: number;
  readonly chatId: string;
  readonly messageId: string;
  readonly eventNamespace: string;
  readonly state: ChatTurnLaunchAttemptState;
  readonly revision: number;
  readonly acceptedRevision?: number;
  readonly claimedRevision?: number;
  readonly intent?: Readonly<Record<string, unknown>>;
  readonly parkedClaimIntent?: Readonly<Record<string, unknown>>;
  readonly queueEntryId?: string;
  readonly asyncQuestionId?: string;
  readonly agentSend?: ChatTurnLaunchAttemptAgentSend;
  readonly agentSessionRules?: readonly ApprovalRule[];
  readonly hiddenContext?: ChatTurnLaunchAttemptHiddenContext;
  readonly requiredAccountProxyConnectionId?: string;
  readonly expectedAccount?: string;
  readonly sentOwner?: ChatTurnLaunchAttemptOwner;
  readonly queuedPayer?: ChatTurnQueuedPayer;
  readonly toolsCheckWait?: ChatTurnToolsCheckWait;
  readonly providerSession?: ChatTurnLaunchAttemptProviderSession;
  readonly agentSession?: ChatTurnLaunchAttemptAgentSession;
  readonly given?: ChatTurnLaunchAttemptGiven;
  readonly agentSent?: ChatAgentSentInfo | ExternalAgentSender;
  readonly botModeOrigins?: unknown;
  readonly stagedTextDigest?: string;
  readonly promptWritten?: true;
  readonly stagedText?: string;
  readonly stagedFilesDigest?: string;
  readonly asyncAnswer?: ChatTurnLaunchAttemptAsyncAnswer;
  readonly planImplementation?: z.infer<
    typeof TrackedPlanImplementationInputSchema
  >;
  readonly planLinksBefore?: readonly string[];
  readonly deviceStart?: ChatTurnDeviceStart;
  readonly planFromFullWindow?: true;
  readonly remoteBridge?: VoiceBridgeIdentity;
  readonly queuedBehindHost?: 'electron_main';
  readonly pairedSender?: PairedSender;
  readonly releasedHere?: true;
  readonly pendingSystemInstructionIds?: readonly string[];
  readonly manualResume?: true;
  readonly automatic?: true;
  readonly writtenByPerson?: true;
  readonly automationRun?: true;
  readonly automationGrants?: CoreChatAutomationGrants;
  readonly voiceHandoff?: true;
  readonly continuesAutomated?: true;
  readonly initializedBotProvider?: true;
  readonly quickTurn?: true;
  readonly withdrawnBeforeConsume?: true;
  readonly workerEnd?: {
    readonly attemptRef: string;
    readonly admissionGeneration: number;
    readonly turnRunId: string;
    readonly outcome: ChatTurnRunOutcome;
  };
  readonly scoped?: true;
  readonly claim?: {
    readonly host?: 'electron_main';
    readonly launchRequestId: string;
    readonly intentDigest: string;
    readonly turnRunId: string;
    readonly consuming?: boolean;
    readonly quitRecorded?: true;
    readonly markedBefore?: true;
    readonly agentModel?: string;
  };
  readonly promptAcceptedKey?: string;
  readonly promptNotHandedOver?: true;
  readonly combinedMessageIds?: readonly string[];
  readonly takenRow?: Readonly<Record<string, unknown>>;
  readonly priorRemoteTurnLatch?: string;
  readonly reason?: string;
  readonly stopRequestId?: string;
  readonly blockingTurnId?: string;
  readonly queueRevision?: number;
  readonly queueRowEdited?: true;
  readonly parkedUnstopped?: true;
  readonly requeuedAs?: string;
  readonly newChatStartedAt?: number;
  readonly outcome?: ChatTurnRunOutcome;
  readonly wake?: ChatTurnLaunchAttemptWake;
  readonly sessionUnsaved?: { readonly over: string | null };
  readonly transcriptIncomplete?: true;
}

export function isChatTurnRun({
  state,
}: Pick<ChatTurnLaunchAttemptRecord, 'state'>): boolean {
  return state === 'accepted' || state === 'ended';
}

type RunOrder = Pick<
  ChatTurnLaunchAttemptRecord,
  'acceptedRevision' | 'claimedRevision' | 'revision'
>;

const runOrder = (run: RunOrder): number =>
  run.acceptedRevision ?? run.claimedRevision ?? run.revision;

export function ranAfter(a: RunOrder, b: RunOrder): boolean {
  return runOrder(a) > runOrder(b);
}

export function newestChatTurnRun(
  records: readonly ChatTurnLaunchAttemptRecord[],
  chatId: string,
): ChatTurnLaunchAttemptRecord | undefined {
  let newest: ChatTurnLaunchAttemptRecord | undefined;
  for (const record of records)
    if (
      record.chatId === chatId &&
      isChatTurnRun(record) &&
      (!newest || ranAfter(record, newest))
    )
      newest = record;
  return newest;
}

export interface ChatTurnQueuedRow {
  readonly chatId: string;
  readonly messageId?: string;
  readonly rowId: string;
}

export interface ChatTurnLaunchAttemptLedger {
  readonly version: 1;
  readonly floor: number;
  readonly records: readonly ChatTurnLaunchAttemptRecord[];
}

export function isUnclaimedAnswerAttempt(
  record: Pick<
    ChatTurnLaunchAttemptRecord,
    'state' | 'claim' | 'queueEntryId' | 'asyncQuestionId'
  >,
): boolean {
  return (
    record.asyncQuestionId !== undefined &&
    record.state === 'admitted' &&
    record.claim === undefined &&
    record.queueEntryId === undefined
  );
}

export class ChatTurnLaunchAttemptsSaturatedError extends Error {}

export class ChatTurnLaunchAttemptsUnreadableError extends Error {}

export function chatTurnPromptAcceptedKey(turnRunId: string): string {
  return `turn-prompt-accepted:${turnRunId}`;
}

const generation = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const text = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512;

const senderFields = CoreChatMessageSendAgentSendSchema.shape;
const originId = z.string().refine(isValidId);
const senderFacts = z.strictObject({
  hiddenContext: senderFields.hiddenContext,
  provenance: z.strictObject({
    ...senderFields.provenance.shape,
    botModeOrigins: z.unknown().optional(),
    agentOrigin: z
      .strictObject({
        projectId: originId,
        worktreeId: originId,
        chatId: originId,
      })
      .optional(),
    automationContinuation: z.literal(true).optional(),
  }),
});

export function limitsRules({
  provenance,
}: {
  readonly provenance: Readonly<Record<string, unknown>>;
}): boolean {
  return (
    Reflect.get(Object(provenance.sender), 'kind') === 'project' ||
    provenance.agentOrigin !== undefined
  );
}

export function isChatTurnAgentSend(
  value: unknown,
  messageId: string,
): value is ChatTurnLaunchAttemptAgentSend {
  const parsed = senderFacts.safeParse(value);
  if (!parsed.success) return false;
  const {
    acceptedInputId,
    botModeOrigins,
    sender,
    owner,
    agentOrigin,
    automationContinuation,
  } = parsed.data.provenance;
  if (
    acceptedInputId !== messageId ||
    !isValidId(acceptedInputId) ||
    parseBotModeOrigins(botModeOrigins).kind === 'garbled'
  )
    return false;
  const accepted = parseChatAgentSentInfo({
    sender,
    chatTitle: '',
    projectLabel: '',
  })?.sender;
  if (
    !accepted ||
    accepted.kind === 'cloud_chat' ||
    Object.keys(sender).length !== Object.keys(accepted).length
  )
    return false;
  if (
    accepted.kind !== 'pipeline' &&
    (agentOrigin !== undefined || automationContinuation !== undefined)
  )
    return false;
  const ownerKeys = Object.keys(owner).length;
  if (accepted.kind === 'bot')
    return isBotId(accepted.botId) && owner.kind === 'none' && ownerKeys === 1;
  return (
    isAgentSenderProjectOwner(owner) &&
    ownerKeys === (owner.kind === 'organization' ? 2 : 1)
  );
}

export const neverHadItsPrompt = (
  record: ChatTurnLaunchAttemptRecord,
): boolean =>
  record.withdrawnBeforeConsume === true ||
  record.claim?.consuming === false ||
  record.state === 'parked' ||
  (record.state === 'rejected' && record.reason === 'harness_unavailable');

function isGiven(value: unknown): value is ChatTurnLaunchAttemptGiven {
  return (
    isRecord(value) &&
    typeof value.digest === 'string' &&
    /^[a-f0-9]{64}$/.test(value.digest) &&
    (value.quotes === undefined ||
      (Array.isArray(value.quotes) && value.quotes.every(text)))
  );
}

const sessionOfAttempt = ({
  agentSession,
  providerSession,
}: ChatTurnLaunchAttemptRecord): AttemptSession | undefined =>
  isAgentSession(agentSession) ? agentSession : providerSession;

function isRecordEntry(value: unknown): value is ChatTurnLaunchAttemptRecord {
  if (!isRecord(value)) return false;
  const claim = value.claim;
  const workerEnd = value.workerEnd;
  return (
    text(value.attemptRef) &&
    generation(value.admissionGeneration) &&
    value.admissionGeneration >= 1 &&
    text(value.chatId) &&
    text(value.messageId) &&
    text(value.eventNamespace) &&
    generation(value.revision) &&
    (value.acceptedRevision === undefined ||
      generation(value.acceptedRevision)) &&
    (value.claimedRevision === undefined ||
      generation(value.claimedRevision)) &&
    (CHAT_TURN_LAUNCH_ATTEMPT_STATES as readonly unknown[]).includes(
      value.state,
    ) &&
    (value.intent === undefined || isRecord(value.intent)) &&
    (value.parkedClaimIntent === undefined ||
      (value.state === 'admitted' &&
        claim === undefined &&
        isRecord(value.parkedClaimIntent))) &&
    (value.queueEntryId === undefined || text(value.queueEntryId)) &&
    (value.asyncQuestionId === undefined || text(value.asyncQuestionId)) &&
    (value.agentSend === undefined ||
      isChatTurnAgentSend(value.agentSend, value.messageId)) &&
    (value.agentSessionRules === undefined ||
      Array.isArray(value.agentSessionRules)) &&
    (value.hiddenContext === undefined ||
      isHiddenContext(value.hiddenContext)) &&
    (value.requiredAccountProxyConnectionId === undefined ||
      text(value.requiredAccountProxyConnectionId)) &&
    (value.expectedAccount === undefined || text(value.expectedAccount)) &&
    (value.priorRemoteTurnLatch === undefined ||
      typeof value.priorRemoteTurnLatch === 'string') &&
    (value.providerSession === undefined ||
      isProviderSession(value.providerSession)) &&
    (value.given === undefined || isGiven(value.given)) &&
    (value.agentSent === undefined ||
      (value.agentSend === undefined
        ? parseExternalAgentSender(value.agentSent) !== null
        : parseChatAgentSentInfo(value.agentSent) !== undefined)) &&
    (value.stagedTextDigest === undefined ||
      (typeof value.stagedTextDigest === 'string' &&
        /^[a-f0-9]{64}$/.test(value.stagedTextDigest))) &&
    (value.promptWritten === undefined || value.promptWritten === true) &&
    (value.stagedText === undefined || typeof value.stagedText === 'string') &&
    (value.stagedFilesDigest === undefined ||
      (value.stagedTextDigest !== undefined &&
        typeof value.stagedFilesDigest === 'string' &&
        /^[a-f0-9]{64}$/.test(value.stagedFilesDigest))) &&
    (value.asyncAnswer === undefined ||
      (value.stagedTextDigest !== undefined &&
        asyncAnswerFacts.safeParse(value.asyncAnswer).success)) &&
    (value.deviceStart === undefined ||
      (CHAT_TURN_DEVICE_STARTS.some((start) => start === value.deviceStart) &&
        value.remoteBridge !== undefined &&
        value.intent !== undefined &&
        value.queueEntryId === undefined &&
        value.stagedTextDigest === undefined)) &&
    (value.planImplementation === undefined ||
      (value.stagedTextDigest !== undefined &&
        value.remoteBridge !== undefined &&
        TrackedPlanImplementationInputSchema.safeParse(value.planImplementation)
          .success)) &&
    (value.planLinksBefore === undefined ||
      (Array.isArray(value.planLinksBefore) &&
        value.planLinksBefore.every(
          (id: unknown) =>
            typeof id === 'string' && id.length > 0 && id.length <= 512,
        ))) &&
    (value.remoteBridge === undefined ||
      VoiceBridgeIdentitySchema.safeParse(value.remoteBridge).success) &&
    (value.queuedBehindHost === undefined ||
      value.queuedBehindHost === 'electron_main') &&
    (value.pairedSender === undefined ||
      PairedSenderSchema.safeParse(value.pairedSender).success) &&
    (value.releasedHere === undefined || value.releasedHere === true) &&
    (value.promptAcceptedKey === undefined || text(value.promptAcceptedKey)) &&
    (value.promptNotHandedOver === undefined ||
      (value.promptNotHandedOver === true &&
        value.state === 'ended' &&
        isRecord(claim) &&
        claim.host === 'electron_main' &&
        value.promptAcceptedKey === undefined)) &&
    (value.combinedMessageIds === undefined ||
      (Array.isArray(value.combinedMessageIds) &&
        value.combinedMessageIds.every(text))) &&
    (value.pendingSystemInstructionIds === undefined ||
      (Array.isArray(value.pendingSystemInstructionIds) &&
        value.pendingSystemInstructionIds.length <= 100 &&
        value.pendingSystemInstructionIds.every(text))) &&
    (value.manualResume === undefined || value.manualResume === true) &&
    (value.automatic === undefined || value.automatic === true) &&
    (value.writtenByPerson === undefined || value.writtenByPerson === true) &&
    (value.automationRun === undefined || value.automationRun === true) &&
    (value.scheduledRun === undefined ||
      (isRecord(value.scheduledRun) &&
        text(value.scheduledRun.runId) &&
        text(value.scheduledRun.saved) &&
        text(value.scheduledRun.workflow))) &&
    (value.automationGrants === undefined ||
      (value.automationRun === true &&
        CoreChatAutomationGrantsSchema.safeParse(value.automationGrants)
          .success)) &&
    (value.voiceHandoff === undefined || value.voiceHandoff === true) &&
    (value.continuesAutomated === undefined ||
      value.continuesAutomated === true) &&
    (value.initializedBotProvider === undefined ||
      value.initializedBotProvider === true) &&
    (value.quickTurn === undefined || value.quickTurn === true) &&
    (value.takenRow === undefined || isRecord(value.takenRow)) &&
    (value.sentOwner === undefined || isSentOwner(value.sentOwner)) &&
    (value.queuedPayer === undefined ||
      QueuedPayerSchema.safeParse(value.queuedPayer).success) &&
    (value.toolsCheckWait === undefined ||
      ToolsCheckWaitSchema.safeParse(value.toolsCheckWait).success) &&
    (value.scoped === undefined || value.scoped === true) &&
    (value.reason === undefined || text(value.reason)) &&
    (value.stopRequestId === undefined || text(value.stopRequestId)) &&
    (value.blockingTurnId === undefined || text(value.blockingTurnId)) &&
    (value.queueRevision === undefined || generation(value.queueRevision)) &&
    (value.queueRowEdited === undefined || value.queueRowEdited === true) &&
    (value.parkedUnstopped === undefined || value.parkedUnstopped === true) &&
    (value.requeuedAs === undefined || text(value.requeuedAs)) &&
    (value.newChatStartedAt === undefined ||
      generation(value.newChatStartedAt)) &&
    (value.state !== 'parked' ||
      (text(value.queueEntryId) &&
        text(value.blockingTurnId) &&
        generation(value.queueRevision) &&
        claim !== undefined)) &&
    (value.sessionUnsaved === undefined ||
      (isRecord(value.sessionUnsaved) &&
        (value.sessionUnsaved.over === null ||
          text(value.sessionUnsaved.over)))) &&
    (value.withdrawnBeforeConsume === undefined ||
      value.withdrawnBeforeConsume === true) &&
    (value.workerEnd === undefined ||
      (isRecord(workerEnd) &&
        text(workerEnd.attemptRef) &&
        generation(workerEnd.admissionGeneration) &&
        text(workerEnd.turnRunId) &&
        CHAT_TURN_RUN_OUTCOMES.some(
          (outcome) => outcome === workerEnd?.outcome,
        ))) &&
    (value.outcome === undefined ||
      (CHAT_TURN_RUN_OUTCOMES as readonly unknown[]).includes(value.outcome)) &&
    (isChatTurnWakeNamespace(value.eventNamespace)
      ? isWake(value.wake)
      : value.wake === undefined) &&
    (claim === undefined ||
      (isRecord(claim) &&
        (claim.host === undefined || claim.host === 'electron_main') &&
        text(claim.launchRequestId) &&
        text(claim.intentDigest) &&
        text(claim.turnRunId) &&
        (claim.consuming === undefined ||
          typeof claim.consuming === 'boolean') &&
        (claim.quitRecorded === undefined ||
          (claim.quitRecorded === true && claim.consuming === true)) &&
        (claim.agentModel === undefined || text(claim.agentModel)) &&
        (claim.markedBefore === undefined || claim.markedBefore === true)))
  );
}

export function readChatTurnLaunchAttemptLedger(
  value: unknown,
): ChatTurnLaunchAttemptLedger | undefined {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !generation(value.floor) ||
    !Array.isArray(value.records) ||
    value.records.length > CHAT_TURN_LAUNCH_ATTEMPTS_PER_SCOPE ||
    !value.records.every(isRecordEntry)
  )
    return undefined;
  return value as unknown as ChatTurnLaunchAttemptLedger;
}

const SPOKEN_ON_AUTO = 'choosesModel';

function onTheChatsModel(
  record: ChatTurnLaunchAttemptRecord,
): ChatTurnLaunchAttemptRecord {
  const { intent } = record;
  if (
    !intent ||
    (intent.modelSelectionMode !== 'auto' &&
      Reflect.get(record, SPOKEN_ON_AUTO) !== true) ||
    intent.defaultRoute !== undefined ||
    record.queueEntryId === undefined ||
    (record.state !== 'parked' &&
      (record.state !== 'admitted' || record.claim !== undefined)) ||
    !isRecord(intent.model)
  )
    return record;
  const { modelSelectionMode: _auto, ...kept } = intent;
  void _auto;
  const waiting: ChatTurnLaunchAttemptRecord = {
    ...record,
    intent: {
      ...kept,
      model: { ...intent.model, selectedModelId: null },
      harness: { providerType: null, executionHarness: null },
    },
  };
  Reflect.deleteProperty(waiting, SPOKEN_ON_AUTO);
  return waiting;
}

const messageKey = ({
  chatId,
  messageId,
}: Pick<ChatTurnLaunchAttemptRecord, 'chatId' | 'messageId'>): string =>
  JSON.stringify([chatId, messageId]);

const isRowOf = (
  row: ChatTurnQueuedRow,
  { chatId, messageId, queueEntryId }: ChatTurnLaunchAttemptRecord,
): boolean =>
  row.chatId === chatId &&
  row.rowId === queueEntryId &&
  (row.messageId === undefined || row.messageId === messageId);

export function withoutStagedText(
  ledger: ChatTurnLaunchAttemptLedger,
): ChatTurnLaunchAttemptLedger {
  if (
    !ledger.records.some(
      ({ stagedText, asyncAnswer, planImplementation }) =>
        stagedText !== undefined ||
        asyncAnswer !== undefined ||
        planImplementation !== undefined,
    )
  )
    return ledger;
  return {
    ...ledger,
    records: ledger.records.map(
      ({ stagedText: _text, asyncAnswer, planImplementation, ...record }) => {
        void _text;
        return asyncAnswer || planImplementation
          ? {
              ...record,
              state: 'rejected' as const,
              reason: 'host_unavailable',
            }
          : record;
      },
    ),
  };
}

export class ChatTurnLaunchAttemptsView {
  private records: ChatTurnLaunchAttemptRecord[];
  private spentFloor: number;
  private changed = false;
  private readonly unreadable: boolean;

  public constructor(
    stored: unknown,
    private readonly revision: number,
    private readonly queuedRows?: () => readonly ChatTurnQueuedRow[],
  ) {
    const ledger =
      stored === undefined
        ? { version: 1 as const, floor: 0, records: [] }
        : readChatTurnLaunchAttemptLedger(stored);
    this.unreadable = ledger === undefined;
    this.records = (ledger?.records ?? []).map(onTheChatsModel);
    this.spentFloor = ledger?.floor ?? 0;
  }

  public get dirty(): boolean {
    return this.changed;
  }

  public get floor(): number {
    this.assertReadable();
    return this.spentFloor;
  }

  public find(attemptRef: string): ChatTurnLaunchAttemptRecord | undefined {
    this.assertReadable();
    return this.records.find((record) => record.attemptRef === attemptRef);
  }

  public forMessage(
    chatId: string,
    messageId: string,
  ): ChatTurnLaunchAttemptRecord | undefined {
    this.assertReadable();
    let newest: ChatTurnLaunchAttemptRecord | undefined;
    for (const record of this.records)
      if (
        record.chatId === chatId &&
        record.messageId === messageId &&
        !isChatTurnWakeNamespace(record.eventNamespace) &&
        (!newest || record.admissionGeneration > newest.admissionGeneration)
      )
        newest = record;
    return newest;
  }

  public forWake(
    chatId: string,
    eventNamespace: string,
  ): ChatTurnLaunchAttemptRecord | undefined {
    this.assertReadable();
    return this.records.find(
      (record) =>
        record.chatId === chatId && record.eventNamespace === eventNamespace,
    );
  }

  public forRun(
    chatId: string,
    turnRunId: string,
  ): ChatTurnLaunchAttemptRecord | undefined {
    this.assertReadable();
    return this.records.find(
      (record) =>
        record.chatId === chatId && record.claim?.turnRunId === turnRunId,
    );
  }

  public runHolding(
    chatId: string,
    turnRunId: string,
  ): ChatTurnLaunchAttemptRecord | undefined {
    const run = this.forRun(chatId, turnRunId);
    const holds = (record: ChatTurnLaunchAttemptRecord): boolean =>
      record.state === 'claimed' || record.state === 'accepted';
    if (!run || !holds(run)) return undefined;
    const replaced = this.records.some(
      (later) =>
        later.chatId === chatId &&
        later.claim !== undefined &&
        later.claim.turnRunId !== turnRunId &&
        (holds(later) || later.state === 'ended') &&
        ranAfter(later, run),
    );
    return replaced ? undefined : run;
  }

  public sessionBefore(
    attempt: Pick<
      ChatTurnLaunchAttemptRecord,
      'chatId' | 'messageId' | 'eventNamespace' | 'admissionGeneration'
    >,
  ):
    | {
        readonly attemptRef: string;
        readonly session: AttemptSession;
        readonly given?: ChatTurnLaunchAttemptGiven;
        readonly since: readonly ChatTurnLaunchAttemptGiven[];
        readonly edited: boolean;
      }
    | undefined {
    this.assertReadable();
    const own = this.records.filter(
      (record) =>
        record.chatId === attempt.chatId &&
        record.messageId === attempt.messageId &&
        record.eventNamespace === attempt.eventNamespace &&
        record.admissionGeneration <= attempt.admissionGeneration,
    );
    let newest: ChatTurnLaunchAttemptRecord | undefined;
    for (const record of own)
      if (
        sessionOfAttempt(record) &&
        record.admissionGeneration < attempt.admissionGeneration &&
        (!newest || record.admissionGeneration > newest.admissionGeneration)
      )
        newest = record;
    const session = newest && sessionOfAttempt(newest);
    if (!newest || !session) return undefined;
    const reported = newest.admissionGeneration;
    const later = own.filter(
      ({ admissionGeneration }) => admissionGeneration > reported,
    );
    return {
      attemptRef: newest.attemptRef,
      session,
      ...(newest.given && { given: newest.given }),
      since: later.flatMap((record) =>
        record.given && !neverHadItsPrompt(record) ? [record.given] : [],
      ),
      edited: later.some(
        ({ queueRowEdited, stopRequestId }) =>
          queueRowEdited === true ||
          stopRequestId?.startsWith('queue-edit:') === true,
      ),
    };
  }

  public noteGivenBeforeEdit(
    attempt: ChatTurnLaunchAttemptRecord,
    before: ChatTurnLaunchAttemptGiven,
  ): void {
    const proven = this.sessionBefore(attempt);
    if (!proven || proven.given || proven.edited) return;
    const reported = this.records.find(
      ({ attemptRef }) => attemptRef === proven.attemptRef,
    );
    if (reported) this.put({ ...reported, given: before });
  }

  public recordSession(
    turnRunId: string,
    session: AttemptSession,
    given?: ChatTurnLaunchAttemptGiven,
  ): void {
    this.assertReadable();
    const record = this.records.find(
      ({ claim }) => claim?.turnRunId === turnRunId,
    );
    const known = record && sessionOfAttempt(record);
    if (
      !record ||
      (known?.provider === session.provider && known.id === session.id)
    )
      return;
    if (isAgentSession(session))
      this.put({ ...record, agentSession: session, ...(given && { given }) });
    else if (isProviderSession(session))
      this.put({
        ...record,
        providerSession: session,
        ...(given && { given }),
      });
  }

  public nextGeneration(): number {
    this.assertReadable();
    return (
      Math.max(
        this.spentFloor,
        ...this.records.map((record) => record.admissionGeneration),
      ) + 1
    );
  }

  public replaceMainOffer(
    previousRef: string,
    next: Omit<ChatTurnLaunchAttemptRecord, 'revision'>,
  ): void {
    const current = this.forMessage(next.chatId, next.messageId);
    if (
      !current ||
      current.attemptRef !== previousRef ||
      current.state !== 'admitted' ||
      current.claim ||
      !current.queuedBehindHost ||
      current.queueEntryId === undefined ||
      next.queueEntryId !== current.queueEntryId ||
      next.eventNamespace !== current.eventNamespace ||
      next.queuedBehindHost !== current.queuedBehindHost ||
      next.admissionGeneration !== this.nextGeneration() ||
      next.state !== 'admitted' ||
      next.claim ||
      this.find(next.attemptRef)
    )
      throw new Error('The edited row no longer matches its offer.');
    this.put({
      ...current,
      state: 'stopped',
      reason: 'stopped_before_handoff',
      stopRequestId: `queue-edit:${previousRef}`,
    });
    this.stage(next, current.parkedClaimIntent);
  }

  public put(
    record: Omit<ChatTurnLaunchAttemptRecord, 'revision'>,
  ): ChatTurnLaunchAttemptRecord {
    return this.stage(record);
  }

  private stage(
    record: Omit<ChatTurnLaunchAttemptRecord, 'revision'>,
    editedProof?: ChatTurnLaunchAttemptRecord['parkedClaimIntent'],
  ): ChatTurnLaunchAttemptRecord {
    this.assertReadable();
    const {
      stagedText,
      asyncAnswer,
      planImplementation,
      claimedRevision: _claimed,
      ...kept
    } = record;
    void _claimed;
    const index = this.records.findIndex(
      (existing) => existing.attemptRef === record.attemptRef,
    );
    const before = this.records[index];
    const claimedRevision =
      record.state !== 'claimed' && record.state !== 'ended'
        ? undefined
        : before?.state === 'claimed'
          ? (before.claimedRevision ?? before.revision)
          : before?.state === 'ended'
            ? before.claimedRevision
            : undefined;
    const staged = {
      ...kept,
      ...(stagedText !== undefined &&
        (record.state === 'admitted' || record.state === 'claimed') && {
          stagedText,
        }),
      ...(asyncAnswer !== undefined &&
        (record.state === 'admitted' || record.state === 'claimed') && {
          asyncAnswer,
        }),
      ...(planImplementation !== undefined &&
        (record.state === 'admitted' || record.state === 'claimed') && {
          planImplementation,
        }),
      revision: this.revision,
      ...(record.state === 'accepted' &&
        before?.state !== 'accepted' && {
          acceptedRevision: this.revision,
        }),
      ...(before?.state === 'accepted' &&
        record.acceptedRevision === undefined && {
          acceptedRevision: before.revision,
        }),
      ...(claimedRevision !== undefined && { claimedRevision }),
    };
    if (staged.state !== 'claimed' || staged.claim?.consuming !== false)
      delete staged.takenRow;
    if (
      staged.state !== 'claimed' &&
      !(
        staged.state === 'accepted' &&
        staged.claim?.host === 'electron_main' &&
        staged.promptAcceptedKey === undefined
      )
    )
      delete staged.priorRemoteTurnLatch;
    delete staged.parkedClaimIntent;
    if (editedProof) staged.parkedClaimIntent = editedProof;
    else if (
      before?.parkedClaimIntent &&
      before.chatId === staged.chatId &&
      before.messageId === staged.messageId &&
      staged.state === 'admitted' &&
      !staged.claim
    )
      staged.parkedClaimIntent = before.parkedClaimIntent;
    if (index >= 0) this.records[index] = staged;
    else {
      if (record.admissionGeneration <= this.spentFloor)
        throw new ChatTurnLaunchAttemptsUnreadableError(
          'A launch attempt cannot reuse a spent generation.',
        );
      if (
        isUnclaimedAnswerAttempt(staged) &&
        this.records.filter(isUnclaimedAnswerAttempt).length >=
          CHAT_UNCLAIMED_ANSWERS_PER_SCOPE
      )
        throw new ChatTurnLaunchAttemptsSaturatedError(
          'Too many answers of this scope wait for their launch.',
        );
      if (this.records.length >= CHAT_TURN_LAUNCH_ATTEMPTS_PER_SCOPE) {
        let evicted = this.evictable(staged);
        if (
          !evicted &&
          staged.state === 'admitted' &&
          !staged.claim &&
          !staged.scoped &&
          staged.queueEntryId !== undefined
        ) {
          const head = this.forMessage(staged.chatId, staged.messageId);
          if (
            head?.state === 'parked' &&
            head.queueEntryId === staged.queueEntryId &&
            head.eventNamespace === staged.eventNamespace &&
            head.admissionGeneration < staged.admissionGeneration
          ) {
            evicted = head;
            if (head.claim && head.intent?.defaultRoute !== undefined)
              staged.parkedClaimIntent = head.intent;
          }
        }
        if (!evicted)
          throw new ChatTurnLaunchAttemptsSaturatedError(
            'Every launch attempt of this scope is still needed.',
          );
        this.spentFloor = Math.max(
          this.spentFloor,
          evicted.admissionGeneration,
        );
        this.records.splice(this.records.indexOf(evicted), 1);
      }
      this.records.push(staged);
    }
    this.changed = true;
    return staged;
  }

  private evictable(
    staged: ChatTurnLaunchAttemptRecord,
  ): ChatTurnLaunchAttemptRecord | undefined {
    const newest = new Map<string, ChatTurnLaunchAttemptRecord>();
    for (const record of [...this.records, staged]) {
      if (isChatTurnWakeNamespace(record.eventNamespace)) continue;
      const known = newest.get(messageKey(record));
      if (!known || record.admissionGeneration > known.admissionGeneration)
        newest.set(messageKey(record), record);
    }
    const rows = this.queuedRows?.();
    const rank = (record: ChatTurnLaunchAttemptRecord): number | undefined => {
      const { state, queueEntryId } = record;
      const lastRun =
        isChatTurnRun(record) &&
        newestChatTurnRun(this.records, record.chatId) === record;
      if (
        state === 'claimed' ||
        (state === 'accepted' &&
          (lastRun || record.claim?.host === 'electron_main')) ||
        isUnclaimedAnswerAttempt(record) ||
        this.vouches(record, staged)
      )
        return undefined;
      if (newest.get(messageKey(record)) === record) {
        if (state === 'parked') return undefined;
        if (state === 'admitted')
          return record.stagedText !== undefined ||
            (queueEntryId !== undefined &&
              (!rows || rows.some((row) => isRowOf(row, record))))
            ? undefined
            : 4;
      }
      if (record.scoped) return 1;
      return lastRun && record.outcome === 'failed' ? 3 : 2;
    };
    let found:
      | { readonly record: ChatTurnLaunchAttemptRecord; readonly kind: number }
      | undefined;
    for (const record of this.records) {
      const kind = rank(record);
      if (
        kind !== undefined &&
        (!staged.scoped || kind <= 2) &&
        (!found ||
          kind < found.kind ||
          (kind === found.kind &&
            record.admissionGeneration < found.record.admissionGeneration))
      )
        found = { record, kind };
    }
    return found?.record;
  }

  private vouches(
    candidate: ChatTurnLaunchAttemptRecord,
    incoming: Pick<ChatTurnLaunchAttemptRecord, 'chatId' | 'messageId'>,
  ): boolean {
    if (candidate.claim === undefined || candidate.intent === undefined)
      return false;
    if (isChatTurnWakeNamespace(candidate.eventNamespace)) return false;
    const sameMessage = (
      other: Pick<ChatTurnLaunchAttemptRecord, 'chatId' | 'messageId'>,
    ): boolean =>
      other.chatId === candidate.chatId &&
      other.messageId === candidate.messageId;
    const newerClaimed = this.records.some(
      (other) =>
        other !== candidate &&
        sameMessage(other) &&
        !isChatTurnWakeNamespace(other.eventNamespace) &&
        other.claim !== undefined &&
        other.intent !== undefined &&
        other.admissionGeneration > candidate.admissionGeneration,
    );
    if (newerClaimed) return false;
    if (sameMessage(incoming)) return true;
    const newest = this.forMessage(candidate.chatId, candidate.messageId);
    return (
      newest !== undefined &&
      newest !== candidate &&
      newest.claim === undefined &&
      newest.state === 'admitted'
    );
  }

  public toLedger(): ChatTurnLaunchAttemptLedger {
    this.assertReadable();
    return { version: 1, floor: this.spentFloor, records: [...this.records] };
  }

  private assertReadable(): void {
    if (this.unreadable)
      throw new ChatTurnLaunchAttemptsUnreadableError(
        'The chat turn launch attempts are unreadable.',
      );
  }
}
