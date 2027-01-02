import { createHash } from 'node:crypto';
import {
  CanopyOperationError,
  canopyCancelledError,
  canopyDeadlineExceededError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyDispatcherInstructionHandlerMap,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { canopyScopedCall } from '@canopy/core-runtime/node';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import {
  type InputLedger,
  type InputRow,
  isInputLedger,
} from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import {
  QUEUE_BUSY_MESSAGE,
  type ChatQueueService,
} from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  type StoppedTurnResumeService,
  type StoppedTurnResumeResult,
} from '@canopy/core-runtime/node/chat/state/services/stopped-turn-resume-service';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_INPUT_DELIVERY_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_QUESTION_RESPOND_AGENT_START_REVISION,
  CORE_CHAT_QUESTION_RESPOND_SCHEMA_REVISION,
  CORE_CHAT_TURN_RESUME_INSTRUCTION_DEFINITIONS,
  type CanopyInstructionResult,
  type CoreChatTurnResumeParams,
} from '@canopy/protocol/canopy-core';
import {
  isBotProjectId,
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import {
  asyncAnswerMessageId,
  REASON_CHAT_CHANGED,
  REASON_KEY_REUSED,
  REASON_NOT_SAVED,
  REASON_READ_ONLY,
  type DaemonChatAsyncAnswerSend,
} from './chat-host-messaging';
import {
  alreadySettled,
  asyncAnswerRefusal,
  mayLearnAnswerOwner,
} from './chat-host-question-refusals';
import {
  externalAgentSenderSchema,
  type ExternalAgentSender,
} from '@canopy/protocol/remote-control/shell/external-agent-sender';
import {
  assertDerivedChatStorageConfined,
  isStoredQuestionList,
  translateChatReadError,
} from './chat-host-reads';
import {
  asyncAnswerOwner,
  INPUT_UNAVAILABLE_TO_QUEUE,
  queueRequestForChat,
  underOwnWorktreeId,
  reopenAsyncQuestionMutations,
  questionIdIsShared,
  REASON_QUESTION_SHARED,
} from './chat-host-queue';
import {
  ChatTurnLaunchAttemptsView,
  DAEMON_CHAT_AGENT_SEND_GRANT,
} from './chat-host-ports';
import {
  answersInStoredOrder,
  daemonQuestionOpenMutationId,
  QUESTION_NOT_OPEN_REASON,
} from './chat-host-question-waits';
import { daemonTurnCancelSummary } from './chat-host-turn-cancel';
import {
  requeueRefusal,
  RequeueRefusedError,
  type RequeueRefusal,
} from './chat-host-requeue';
import type { DaemonChatSearchEngine } from './chat-host-search';
import { holdsOnlyScopedMessages } from './chat-turn-starter';
import { coworkTurnNotContinuedShown } from './cowork-turn-left-in-app';
import { SCOPED_CALLER_FAMILIES } from './scoped-caller-families';

export const DAEMON_CHAT_LIVE_TURN_OPERATIONS = [
  'core.chat.inputDelivery.action',
  'core.chat.question.respond',
  'core.chat.turn.resume',
] as const;

export const DAEMON_CHAT_LIVE_TURN_MODULE = 'core.daemon.chat-live-turns';

const QUESTION_LOOKUP_LIMIT = 20;

const CHAT_NAMESPACES = ['chat_storage_v2', 'chat_storage_manifests'] as const;

const QUESTION_ANSWER_SHAPE_MESSAGE =
  'Send answers keyed by question ID, or dismissed: true.';
const SECRET_REQUEST_MESSAGE =
  'Answer this secret request in its form on this computer.';
const PERSON_HERE_MESSAGE =
  'This question needs someone at the computer running the chat.';
const ASYNC_ANSWER_UNSERVED =
  'Answering an async question sends a message, which this daemon does not do yet.';
const ANSWER_INTENT_MESSAGE =
  'Only an answer to a question asked without waiting takes launch settings.';
const ANSWER_BILLING_MESSAGE =
  'An answer to a question cannot say that no composer sent it.';
const REVISION_MESSAGE =
  'Only a response to a question asked without waiting takes an expected revision.';
const BOT_ANSWER_MESSAGE =
  'Answer this Bot question in the desktop app; this daemon does not start Bot turns.';
const PAIRED_SESSION = /^(remote-bridge:|remote-device:)/u;
const PAIRED_ANSWER_CALLER_MESSAGE =
  "A paired computer's answer comes only through this computer's app.";
const MAIN_ANSWER_CALLER_MESSAGE =
  "Only this computer's app can keep an answer for itself to run.";
const MAIN_ANSWER_INTENT_MESSAGE =
  "Only the person's own answer to a question asked without waiting, with its launch settings, is one the app runs.";
const AGENT_ANSWER_UNREAD =
  'This answer needs the chat read again first. Nothing was sent.';
const PAIRED_CHECK_UNCOMPOSED =
  "This daemon can't check whether a paired computer is still paired, so it doesn't take its answer.";
const STALE_ROW =
  'The message changed. Review its current status before trying again.';
const ROW_HERE_MESSAGE =
  'Change this message on the computer running the chat.';
const RESEND_UNSAFE =
  "This message may have arrived already, so it can't be sent again. Copy it into a new message if you still need it.";
const EDIT_UNSAFE =
  "This message may have arrived already, so it can't be edited.";
const ROW_ON_ITS_WAY = 'This message is still on its way to the agent.';
const ROW_RETURNING = 'This message is going back to the queue.';
const ROW_DISMISSED = 'This message was dismissed already.';
const ROW_UNAVAILABLE =
  'This action is unavailable for the current message status';
const ROW_FOREIGN = 'This message belongs to another chat.';
const ROW_NOT_EDITING = "This message isn't being edited.";
const CANCEL_UNSERVED = "Cancelling this message isn't available yet.";
const RESEND_UNSERVED =
  "Sending this message again isn't available yet. Copy it into a new message.";
const QUEUE_BUSY = 'Another message is being handled. Try again in a moment.';
const REQUEUE_REFUSED: Readonly<Record<RequeueRefusal, string>> = {
  changed: STALE_ROW,
  picked_up: "The agent already had this message, so it can't be sent again.",
  agent:
    'Another agent sent this message. Ask it to send it again, or copy it into a new message.',
  unknown_settings:
    "This message's settings are no longer known, so it can't be sent again as it was. Copy it into a new message.",
};

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PendingQuestion = NonNullable<
  ChatState['tabsFile']['pendingQuestions']
>[number];
type LiveTurnHandlers = CanopyDispatcherInstructionHandlerMap<
  typeof CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS &
    typeof CORE_CHAT_INPUT_DELIVERY_INSTRUCTION_DEFINITIONS
>;
type QuestionHandler = LiveTurnHandlers['core.chat.question.respond'];
type QuestionParams = Parameters<QuestionHandler>[0];
type QuestionResult = Awaited<ReturnType<QuestionHandler>>;
type DeliveryHandler = LiveTurnHandlers['core.chat.inputDelivery.action'];
type DeliveryParams = Parameters<DeliveryHandler>[0];
type DeliveryResult = Awaited<ReturnType<DeliveryHandler>>;
type ResumeResult = CanopyInstructionResult<'core.chat.turn.resume'>;

export interface DaemonChatQuestionWaits {
  isOpen(questionId: string): boolean;
  liveScope?(questionId: string):
    | {
        readonly scope: ScopeKey;
        readonly chatId: string;
        readonly turnId?: string;
      }
    | undefined;
  readonly settle?: (request: {
    readonly scope: ScopeKey;
    readonly chatId: string;
    readonly question: PendingQuestion;
    readonly response:
      | { readonly kind: 'dismiss' }
      | {
          readonly kind: 'answer';
          readonly answers: Readonly<Record<string, unknown>>;
        };
    readonly context: CanopyHandlerContext;
    readonly pairedCheck?: () => Promise<void>;
    readonly beforePublish?: () => void;
    readonly named?: boolean;
    readonly expectedRevision?: number;
    readonly agent?: AgentAnswerReceipt;
  }) => Promise<QuestionResult>;
}

export interface AgentAnswerReceipt {
  readonly agentSent: ExternalAgentSender;
  readonly commandId: string;
  readonly fingerprint: string;
}

export const NO_DAEMON_CHAT_QUESTION_WAITS: DaemonChatQuestionWaits = {
  isOpen: () => false,
};

export type DaemonChatTurnResumeLauncher = (request: {
  readonly scope: ScopeKey;
  readonly chatId: string;
  readonly userMessageId: string;
  readonly attemptId: string;
  readonly isCurrent: () => boolean;
  readonly isOffered?: () => boolean;
  readonly billing?: CoreChatTurnResumeParams['billing'];
  readonly context: CanopyHandlerContext;
}) => Promise<boolean>;

function executionUncomposed(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason: 'execution_uncomposed' },
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });
}

export const refusingDaemonChatTurnResumeLauncher: DaemonChatTurnResumeLauncher =
  () =>
    Promise.reject(
      executionUncomposed(
        'Resuming a turn requires live turn execution, which is not composed on this daemon.',
      ),
    );

export interface DaemonChatLiveTurnModuleOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly getSearch: () =>
    | Pick<DaemonChatSearchEngine, 'scopesForChat'>
    | undefined;
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly resumes: StoppedTurnResumeService;
  readonly questionWaits?: DaemonChatQuestionWaits;
  readonly launchResume?: DaemonChatTurnResumeLauncher;
  readonly sendAsyncAnswer?: DaemonChatAsyncAnswerSend;
  readonly pairedAnswerCheck?: (
    sender: NonNullable<QuestionParams['pairedSender']>,
  ) => Promise<void>;
  readonly admitScope?: <T>(
    scope: ScopeKey,
    run: () => Promise<T>,
  ) => Promise<T>;
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
  readonly now?: () => number;
  readonly requeue?: ChatQueueService['restoreWithdrawnInput'];
}

function isWorkflowScope(scope: ScopeKey): boolean {
  const worktree = scope.worktreeId.toLowerCase();
  return (
    scope.projectId.toLowerCase() === PIPELINE_EDITOR_PROJECT_ID ||
    isWorkflowAssistantScopeId(scope.worktreeId) ||
    isWorkflowAssistantScopeId(worktree) ||
    isLegacyWorkflowArchiveScopeId(scope.worktreeId) ||
    isLegacyWorkflowArchiveScopeId(worktree)
  );
}

function refuseUnlessThisComputer(
  context: CanopyHandlerContext,
  message = PERSON_HERE_MESSAGE,
): void {
  if (context.caller.interfaceKind === 'desktop') return;
  throw new CanopyOperationError({
    kind: 'permission_denied',
    message,
    details: { reason: 'person_here_required' },
    retry: { kind: 'never' },
  });
}

export function settlesOnlyInItsForm(question: PendingQuestion): boolean {
  const items: unknown = question.questions;
  if (!Array.isArray(items)) return true;
  return items.some((item: unknown) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item))
      return true;
    const secret: unknown = Reflect.get(item, 'secret');
    return (
      (secret !== undefined && secret !== false) ||
      Object.prototype.hasOwnProperty.call(item, 'secretRequest')
    );
  });
}

function mainHostedRunAsks(
  state: ChatState,
  chatId: string,
  questionId: string,
): boolean {
  return (
    state.runtimeByChatId[chatId]?.turn?.current?.pauses.some(
      (pause) =>
        pause.ownerKind === 'question' &&
        pause.ownerId === questionId &&
        pause.endedAtMs === undefined,
    ) === true
  );
}

function asyncAnswers(
  question: PendingQuestion,
  answers: Readonly<Record<string, unknown>>,
): NonNullable<PendingQuestion['answers']> {
  const ordered = answersInStoredOrder(question, answers, false);
  ordered.forEach((answer, index) => {
    const options = question.questions[index]?.options ?? [];
    if (
      answer.selectedOptions.length > 1 ||
      answer.selectedOptions.some((option) => !options.includes(option)) ||
      (answer.selectedOptions.length === 0 && !answer.freeformText?.trim())
    )
      throw canopyInvalidArgumentError('Invalid question answer');
  });
  return ordered;
}

type AnswerSend = NonNullable<QuestionResult['answerSend']>;

async function asyncAnswerResult(
  repository: ChatStateV2Repository,
  scope: ScopeKey,
  chatId: string,
  questionId: string,
  sent: Omit<AnswerSend, 'queued'> & { readonly queued?: boolean },
  named: boolean,
): Promise<QuestionResult> {
  const state = await repository.getState(scope, {
    chatIds: [chatId],
    messageAnchor: { messageId: sent.messageId },
  });
  const settled = state.tabsFile.pendingQuestions?.find(
    (item) => item.requestId === questionId && item.chatId === chatId,
  );
  if (
    settled &&
    settled.answeredAt === undefined &&
    sent.outcome === 'already_applied'
  )
    throw asyncAnswerRefusal(
      'answer_retired',
      'This answer was not sent, and the question is open again.',
    );
  if (!settled || asyncAnswerOwner(settled) !== sent.messageId)
    throw alreadySettled(settled, named);
  const summary = daemonTurnCancelSummary(state, scope, chatId);
  if (!summary)
    throw questionError(
      'not_found',
      'core.chat.question.notFound',
      'The question was not found.',
    );
  const queued =
    sent.queued ??
    (state.runtimeByChatId[chatId]?.queuedMessages ?? []).some(
      ({ request }) => request.userMessageId === sent.messageId,
    );
  const queueBound =
    !queued &&
    sent.launchReceipt !== undefined &&
    new ChatTurnLaunchAttemptsView(
      await repository.getTurnLaunchAttempts(scope),
      0,
    ).forMessage(chatId, sent.messageId)?.queueEntryId !== undefined;
  return {
    ...summary,
    answerSend: {
      messageId: sent.messageId,
      outcome: sent.outcome,
      queued,
      ...(queueBound && { leftQueue: true as const }),
      ...(!queued &&
        !queueBound &&
        sent.launchReceipt && { launchReceipt: sent.launchReceipt }),
    },
  };
}

function questionError(
  kind: 'not_found' | 'failed_precondition',
  code: 'core.chat.question.notFound' | 'core.chat.question.invalidState',
  message: string,
  details?: { readonly reason: string },
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    code,
    message,
    ...(details && { details }),
    retry:
      kind === 'not_found'
        ? { kind: 'never' }
        : { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
  });
}

const AGENT_START_INTENT_MESSAGE =
  "Only an agent's answer with its launch settings can be started here.";

function agentAnswerUnverifiable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      "An agent's answer is accepted only from the desktop app that checks its sender.",
    details: {
      reason: 'agent_sender_unverifiable',
      operation: 'core.chat.question.respond',
    },
    retry: { kind: 'never' },
  });
}

type AgentAnswerParams = NonNullable<QuestionParams['agentAnswer']>;

function admitAgentAnswer(
  agentAnswer: AgentAnswerParams,
  dismissed: boolean,
  context: CanopyHandlerContext,
): AgentAnswerParams {
  if (!context.caller.grants.includes(DAEMON_CHAT_AGENT_SEND_GRANT))
    throw agentAnswerUnverifiable();
  const sender = externalAgentSenderSchema.safeParse(
    Reflect.get(Object(agentAnswer), 'agentSent'),
  );
  const commandId: unknown = Reflect.get(Object(agentAnswer), 'commandId');
  const scope: unknown = Reflect.get(Object(agentAnswer), 'scope');
  const workspaceId: unknown = Reflect.get(Object(scope), 'workspaceId');
  const worktreeId: unknown = Reflect.get(Object(scope), 'worktreeId');
  const isId = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= 512;
  if (
    !sender.success ||
    Reflect.get(Object(agentAnswer), 'version') !== 1 ||
    !isId(commandId) ||
    typeof scope !== 'object' ||
    !isId(workspaceId) ||
    !isId(worktreeId)
  )
    throw agentAnswerUnverifiable();
  if (dismissed)
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: PERSON_HERE_MESSAGE,
      details: { reason: 'person_here_required' },
      retry: { kind: 'never' },
    });
  return {
    version: 1,
    agentSent: sender.data,
    commandId,
    scope: { workspaceId, worktreeId },
  };
}

function agentAnswersInStoredOrder(
  question: PendingQuestion,
  answers: Readonly<Record<string, unknown>> | undefined,
): unknown[] | undefined {
  if (!answers) return undefined;
  const has = (key: string): boolean =>
    Object.prototype.hasOwnProperty.call(answers, key);
  const parts = question.questions;
  const lone = parts.length === 1 && !parts[0]?.id;
  const names = (i: number): string[] => [
    ...new Set(
      [
        parts[i]?.id || undefined,
        String(i),
        lone && i === 0 ? question.requestId : undefined,
      ].filter((key): key is string => key !== undefined),
    ),
  ];
  const owner = new Map<string, number>();
  for (const i of parts.keys())
    for (const key of names(i)) {
      const other = owner.get(key);
      owner.set(key, other === undefined || other === i ? i : -1);
    }
  const ordered: unknown[] = [];
  const used = new Set<string>();
  for (const i of parts.keys()) {
    const keys = names(i).filter(has);
    const key = keys[0];
    if (keys.length !== 1 || key === undefined || owner.get(key) !== i)
      return undefined;
    used.add(key);
    ordered.push(answers[key]);
  }
  return Object.keys(answers).every((key) => used.has(key))
    ? ordered
    : undefined;
}

function markedForPerson(question: PendingQuestion): boolean {
  return (
    Reflect.get(question, 'personOnly') !== undefined ||
    question.questionOwner !== undefined
  );
}

async function personOnlyForAgents(
  repository: ChatStateV2Repository,
  scope: ScopeKey,
  question: PendingQuestion,
): Promise<boolean> {
  if (markedForPerson(question)) return true;
  try {
    return !(await repository.hasMutation(
      scope,
      daemonQuestionOpenMutationId(question.requestId),
    ));
  } catch (error) {
    return translateChatReadError(error, 'list');
  }
}

const UNMATCHED_AGENT_ANSWER = 'unmatched';

function agentAnswerFingerprint(
  scope: ScopeKey,
  chatId: string,
  question: PendingQuestion,
  answers: Readonly<Record<string, unknown>> | undefined,
  agent: AgentAnswerParams,
): string | undefined {
  const ordered = agentAnswersInStoredOrder(question, answers);
  if (!ordered) return undefined;
  return createHash('sha256')
    .update(
      stableStringify([
        'core.chat.question.respond',
        scope,
        chatId,
        question.requestId,
        ordered,
        agent.agentSent.connectionId,
      ]),
    )
    .digest('hex');
}

async function settledAsyncAnswerForAgent(
  repository: ChatStateV2Repository,
  scope: ScopeKey,
  question: PendingQuestion,
  answers: Readonly<Record<string, unknown>> | undefined,
  agent: AgentAnswerParams,
): Promise<QuestionResult> {
  const { chatId } = question;
  const messageId = asyncAnswerMessageId(agent.commandId);
  if (asyncAnswerOwner(question) !== messageId)
    throw questionError(
      'failed_precondition',
      'core.chat.question.invalidState',
      'The question is already settled.',
      { reason: QUESTION_NOT_OPEN_REASON },
    );
  const state = await repository.getState(scope, {
    chatIds: [chatId],
    messageAnchor: { messageId },
  });
  const sent = state.tabsFile.tabs
    .find(({ id }) => id === chatId)
    ?.messages.find(({ id }) => id === messageId);
  const sender = externalAgentSenderSchema.safeParse(sent?.agentSent);
  const picked = (list: PendingQuestion['answers']): string | undefined =>
    stableStringify(
      (list ?? []).map(({ selectedOptions, freeformText }) => ({
        selectedOptions,
        freeformText: freeformText ?? null,
      })),
    );
  let same = false;
  try {
    same =
      picked(asyncAnswers(question, answers ?? {})) ===
      picked(question.answers);
  } catch {}
  if (
    !same ||
    !sender.success ||
    sender.data.connectionId !== agent.agentSent.connectionId
  )
    throw new CanopyOperationError({
      kind: 'conflict',
      message: 'This idempotency key was used with other parameters.',
      retry: { kind: 'never' },
    });
  const summary = daemonTurnCancelSummary(state, scope, chatId);
  if (!summary)
    throw questionError(
      'not_found',
      'core.chat.question.notFound',
      'The question was not found.',
    );
  return summary;
}

async function sendAsyncAnswerForAgent(
  repository: ChatStateV2Repository,
  send: DaemonChatAsyncAnswerSend,
  scope: ScopeKey,
  question: PendingQuestion,
  answers: Readonly<Record<string, unknown>> | undefined,
  agent: AgentAnswerParams,
  launchIntent: NonNullable<QuestionParams['launchIntent']>,
  startsHere: true | undefined,
): Promise<QuestionResult> {
  const { chatId, requestId } = question;
  const messageId = asyncAnswerMessageId(agent.commandId);
  const { result } = await send({
    scope,
    chatId,
    questionId: requestId,
    answers: asyncAnswers(question, answers ?? {}),
    commandId: agent.commandId,
    launchIntent,
    agentSent: agent.agentSent,
    ...(startsHere && { agentStartsHere: true as const }),
  });
  const { outcome, reason, launchReceipt } = result;
  if (outcome === 'rejected')
    throw reason === REASON_READ_ONLY
      ? asyncAnswerRefusal('chat_read_only', reason)
      : reason === REASON_NOT_SAVED
        ? asyncAnswerRefusal('not_saved', reason)
        : asyncAnswerRefusal(
            'send_refused',
            reason ?? 'The answer was not sent.',
          );
  if (outcome === 'conflict')
    throw reason === REASON_KEY_REUSED
      ? asyncAnswerRefusal('key_reused', reason)
      : asyncAnswerRefusal('chat_changed', reason ?? REASON_CHAT_CHANGED);
  const state = await repository.getState(scope, { chatIds: [chatId] });
  const card = state.tabsFile.pendingQuestions?.find(
    (item) => item.requestId === requestId && item.chatId === chatId,
  );
  const summary = daemonTurnCancelSummary(state, scope, chatId);
  if (!card || !summary || outcome === 'not_found')
    throw questionError(
      'not_found',
      'core.chat.question.notFound',
      'The question was not found.',
    );
  const attempt = new ChatTurnLaunchAttemptsView(
    await repository.getTurnLaunchAttempts(scope),
    0,
  ).forMessage(chatId, messageId);
  const waitsForStart =
    attempt?.state === 'admitted' || attempt?.state === 'claimed';
  if (card.answeredAt !== undefined && !(startsHere && waitsForStart))
    return settledAsyncAnswerForAgent(repository, scope, card, answers, agent);
  if (!launchReceipt || !waitsForStart)
    throw asyncAnswerRefusal(
      'answer_retired',
      'This answer was not sent, and the question is open again.',
    );
  return {
    ...summary,
    answerSend: {
      messageId,
      outcome: outcome === 'applied' ? 'applied' : 'already_applied',
      queued: false,
      launchReceipt,
    },
  };
}

class RowChangeRefused extends Error {
  constructor(readonly reason: string | null) {
    super(reason ?? STALE_ROW);
  }
}

type RowEdit = Omit<DeliveryParams, 'action'> & {
  readonly action: 'dismiss' | 'edit' | 'save-draft' | 'save' | 'close-editor';
};

function rowChangeRefusal(
  row: InputRow,
  scope: ScopeKey,
  { chatId, action }: RowEdit,
): string | undefined {
  const { payload } = row;
  if (
    payload.projectId !== scope.projectId ||
    payload.worktreeId !== scope.worktreeId ||
    payload.chatId !== chatId ||
    payload.userMessageId !== row.id
  )
    return ROW_FOREIGN;
  if (row.dismissedAt !== undefined) return ROW_DISMISSED;
  if (
    row.state === 'sending' ||
    row.state === 'pending' ||
    row.state === 'cancelling'
  )
    return ROW_ON_ITS_WAY;
  if (action === 'dismiss') {
    if (row.state === 'uncertain' && row.ordinaryContinuation === undefined)
      return undefined;
    if (
      row.state === 'queued' ||
      row.ordinaryContinuation !== undefined ||
      row.queueIntent !== undefined
    )
      return ROW_RETURNING;
    return row.state === 'cancelled' ? undefined : ROW_UNAVAILABLE;
  }
  if (row.state === 'uncertain') return EDIT_UNSAFE;
  const editing = row.state === 'editing';
  if (action === 'edit')
    return row.state === 'cancelled' ? undefined : ROW_UNAVAILABLE;
  return editing ? undefined : ROW_NOT_EDITING;
}

function withText(
  payload: InputRow['payload'],
  text: string,
): {
  readonly request: InputRow['payload'];
  readonly reopenedQuestionId?: string;
} {
  const { asyncQuestionId, ...ordinary } = payload;
  if (asyncQuestionId === undefined || text === payload.text)
    return { request: { ...payload, text } };
  return {
    request: { ...ordinary, text },
    reopenedQuestionId: asyncQuestionId,
  };
}

function changedRow(
  row: InputRow,
  { action, text, editToken }: RowEdit,
  now: number,
): { readonly row: InputRow; readonly reopenedQuestionId?: string } {
  const { queueIntent: _intent, editToken: _token, ...rest } = row;
  void _intent;
  void _token;
  switch (action) {
    case 'dismiss':
      return { row: { ...row, dismissedAt: now } };
    case 'edit':
      return {
        row: {
          ...rest,
          state: 'editing',
          draft: row.draft ?? row.text,
          editResubmits: false,
          ...(editToken !== undefined && { editToken }),
        },
      };
    case 'save-draft':
      return { row: { ...row, draft: text ?? row.draft } };
    case 'close-editor':
      return {
        row: {
          ...rest,
          state: 'cancelled',
          draft: text ?? row.draft,
          editResubmits: false,
        },
      };
    case 'save': {
      const { draft: _draft, ...saved } = rest;
      void _draft;
      const { request, reopenedQuestionId } = withText(
        row.payload,
        text ?? row.draft ?? row.text,
      );
      return {
        row: {
          ...saved,
          state: 'cancelled',
          text: request.text,
          payload: request,
          editResubmits: false,
        },
        ...(reopenedQuestionId !== undefined && { reopenedQuestionId }),
      };
    }
  }
}

function deliveryRowOf(
  state: ChatState,
  chatId: string,
  rowId: string,
): { readonly ledger: InputLedger; readonly row: InputRow } | undefined {
  const ledger = state.tabsFile.tabs.find(
    ({ id, kind }) => id === chatId && kind !== 'file',
  )?.inputDelivery;
  if (!isInputLedger(ledger)) return undefined;
  const row = ledger.rows.find(({ id }) => id === rowId);
  return row && { ledger, row };
}

export function createDaemonChatLiveTurnModule(
  options: DaemonChatLiveTurnModuleOptions,
): RuntimeModule {
  const waits = options.questionWaits ?? NO_DAEMON_CHAT_QUESTION_WAITS;
  const launch = options.launchResume ?? refusingDaemonChatTurnResumeLauncher;

  const requireDaemonOwner = (): void => {
    for (const namespace of CHAT_NAMESPACES)
      if (!evaluateStorageWrite(namespace, 'daemon', options.ownership).allowed)
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message:
            'The daemon does not own chat storage under the current ownership rows.',
          details: { reason: 'ownership', namespace },
          retry: { kind: 'never' },
        });
  };

  const requireRepository = (): ChatStateV2Repository => {
    const repository = options.getRepository();
    if (!repository)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The daemon chat state host is not ready.',
        retry: { kind: 'never' },
      });
    return repository;
  };

  const confine = async (scope: ScopeKey): Promise<void> => {
    try {
      validateChatScopeIds(scope.projectId, scope.worktreeId);
    } catch {
      throw canopyInvalidArgumentError('Invalid chat scope identifier.');
    }
    if (isWorkflowScope(scope))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Workflow assistant chats are not managed here.',
        retry: { kind: 'never' },
      });
    try {
      await assertDerivedChatStorageConfined(options.dataRoot, {
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
      });
    } catch (error) {
      translateChatReadError(error, 'list');
    }
  };

  const readScope = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    chatId: string,
  ): Promise<ChatState> => {
    await confine(scope);
    try {
      return await repository.getState(scope, { chatIds: [chatId] });
    } catch (error) {
      translateChatReadError(error, 'list');
    }
  };

  const agentAnswerReplay = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    chatId: string,
    commandId: string,
    fingerprint: string | undefined,
  ): Promise<QuestionResult | undefined> => {
    let saved: Awaited<ReturnType<ChatStateV2Repository['getReceipt']>>;
    try {
      saved = await repository.getReceipt(scope, commandId);
    } catch (error) {
      return translateChatReadError(error, 'list');
    }
    if (!saved) return undefined;
    if (
      fingerprint === undefined ||
      saved.queueRequestFingerprint !== fingerprint
    )
      throw new CanopyOperationError({
        kind: 'conflict',
        message: 'This idempotency key was used with other parameters.',
        retry: { kind: 'never' },
      });
    const state = await readScope(repository, scope, chatId);
    const summary = daemonTurnCancelSummary(state, scope, chatId);
    if (!summary)
      throw questionError(
        'not_found',
        'core.chat.question.notFound',
        'The question was not found.',
      );
    return summary;
  };

  const respond = async (
    params: QuestionParams,
    context: CanopyHandlerContext,
  ): Promise<QuestionResult> => {
    requireDaemonOwner();
    const scoped = canopyScopedCall(context, SCOPED_CALLER_FAMILIES.answer);
    if (!scoped) refuseUnlessThisComputer(context);
    const { caller } = context;
    if (
      PAIRED_SESSION.test(caller.clientInstanceId) ||
      PAIRED_SESSION.test(caller.principalId) ||
      (params.pairedSender !== undefined &&
        (caller.interfaceKind !== 'desktop' ||
          !caller.grants.includes('core.chat.ingest') ||
          !caller.grants.includes('core.chat.write')))
    )
      throw asyncAnswerRefusal(
        'paired_answer_caller',
        PAIRED_ANSWER_CALLER_MESSAGE,
      );
    if (
      params.mainHosted !== undefined &&
      (caller.interfaceKind !== 'desktop' ||
        !caller.grants.includes('core.chat.ingest') ||
        !caller.grants.includes('core.chat.write'))
    )
      throw asyncAnswerRefusal(
        'main_answer_caller',
        MAIN_ANSWER_CALLER_MESSAGE,
      );
    const { chatId, questionId, answers, dismissed } = params;
    if (
      params.agentAnswer !== undefined &&
      (params.pairedSender !== undefined ||
        (params.launchIntent !== undefined &&
          (!caller.grants.includes('core.chat.ingest') ||
            !caller.grants.includes('core.chat.write'))))
    )
      throw agentAnswerUnverifiable();
    const agent =
      params.agentAnswer === undefined
        ? undefined
        : admitAgentAnswer(params.agentAnswer, dismissed === true, context);
    const shapeValid =
      dismissed === true
        ? answers === undefined
        : answers !== undefined && Object.keys(answers).length > 0;
    if (!shapeValid)
      throw canopyInvalidArgumentError(QUESTION_ANSWER_SHAPE_MESSAGE);
    if (params.launchIntent !== undefined && dismissed === true)
      throw canopyInvalidArgumentError(ANSWER_INTENT_MESSAGE);
    if (params.launchIntent?.billing?.from === 'no_composer')
      throw canopyInvalidArgumentError(ANSWER_BILLING_MESSAGE);
    if (
      params.mainHosted !== undefined &&
      (params.launchIntent === undefined || agent)
    )
      throw canopyInvalidArgumentError(MAIN_ANSWER_INTENT_MESSAGE);
    if (params.agentStartsHere && (params.launchIntent === undefined || !agent))
      throw canopyInvalidArgumentError(AGENT_START_INTENT_MESSAGE);
    const repository = requireRepository();
    const namedScope: ScopeKey | undefined = params.scope && {
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
    };
    const search = options.getSearch();
    if (!search && !namedScope)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The chat lookup is unavailable.',
        retry: { kind: 'same_request', delayMs: 1_000 },
      });
    let readFailed = false;
    const live = waits.liveScope?.(questionId);
    const answerKey = params.commandId;
    const repeatsAnswer = (card: PendingQuestion): boolean =>
      dismissed !== true &&
      card.delivery === 'async' &&
      params.launchIntent !== undefined &&
      answerKey !== undefined &&
      asyncAnswerOwner(card) === asyncAnswerMessageId(answerKey);
    let found:
      | { scope: ScopeKey; question: PendingQuestion; state: ChatState }
      | undefined;
    const candidates = namedScope
      ? [namedScope]
      : live?.chatId === chatId
        ? [live.scope]
        : ((await search?.scopesForChat(chatId, QUESTION_LOOKUP_LIMIT, {
            requireCurrent: true,
          })) ?? []);
    for (const scope of candidates) {
      let state: ChatState;
      try {
        state = await readScope(repository, scope, chatId);
      } catch (error) {
        if (
          namedScope &&
          error instanceof CanopyOperationError &&
          (error.payload.kind === 'permission_denied' ||
            error.payload.kind === 'invalid_argument')
        )
          throw error;
        readFailed = true;
        continue;
      }
      const question = state.tabsFile.pendingQuestions?.find(
        (item) => item.requestId === questionId && item.chatId === chatId,
      );
      if (!question) continue;
      if (repeatsAnswer(question)) {
        found = { scope, question, state };
        break;
      }
      if (!found) found = { scope, question, state };
      else if (question.answeredAt === undefined) {
        if (found.question.answeredAt === undefined)
          throw questionError(
            'failed_precondition',
            'core.chat.question.invalidState',
            dismissed
              ? 'This question is open in more than one workspace, so it was not dismissed.'
              : "Couldn't send your answer because this question is open in more than one workspace.",
          );
        found = { scope, question, state };
      }
      if (question.delivery !== 'async') break;
    }
    if (readFailed && (!found || found.question.delivery === 'async'))
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'Chat state is unavailable.',
        retry: { kind: 'same_request', delayMs: 1_000 },
      });
    if (!found) {
      throw questionError(
        'not_found',
        'core.chat.question.notFound',
        'The question was not found.',
      );
    }
    if (
      agent &&
      (found.scope.projectId !== agent.scope.workspaceId ||
        found.scope.worktreeId !== agent.scope.worktreeId)
    )
      throw questionError(
        'not_found',
        'core.chat.question.notFound',
        'The question was not found.',
      );
    const { question } = found;
    const pairedSender = params.pairedSender;
    if (pairedSender && settlesOnlyInItsForm(question))
      throw asyncAnswerRefusal('person_here_required', PERSON_HERE_MESSAGE);
    if (settlesOnlyInItsForm(question))
      throw canopyInvalidArgumentError(SECRET_REQUEST_MESSAGE);
    if (!isStoredQuestionList(question.questions))
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.chat.question.invalidState',
        message: 'This question could not be read.',
        retry: { kind: 'never' },
      });
    if (params.launchIntent !== undefined && question.delivery !== 'async')
      throw canopyInvalidArgumentError(ANSWER_INTENT_MESSAGE);
    if (
      params.expectedRevision !== undefined &&
      (question.delivery !== 'async' || agent)
    )
      throw canopyInvalidArgumentError(REVISION_MESSAGE);
    if (agent && question.delivery === 'async') {
      if (markedForPerson(question))
        throw new CanopyOperationError({
          kind: 'permission_denied',
          message: PERSON_HERE_MESSAGE,
          details: { reason: 'person_here_required' },
          retry: { kind: 'never' },
        });
      const { scope } = found;
      const mayStillStart =
        params.agentStartsHere &&
        asyncAnswerOwner(question) === asyncAnswerMessageId(agent.commandId);
      if (question.answeredAt !== undefined && !mayStillStart)
        return settledAsyncAnswerForAgent(
          repository,
          scope,
          question,
          answers,
          agent,
        );
      const send = options.sendAsyncAnswer;
      const { launchIntent } = params;
      if (launchIntent === undefined || !send)
        throw executionUncomposed(AGENT_ANSWER_UNREAD);
      if (isBotProjectId(scope.projectId))
        throw asyncAnswerRefusal('bot_chat', BOT_ANSWER_MESSAGE);
      const sendIt = (): Promise<QuestionResult> =>
        sendAsyncAnswerForAgent(
          repository,
          send,
          scope,
          question,
          answers,
          agent,
          launchIntent,
          params.agentStartsHere,
        );
      return options.admitScope ? options.admitScope(scope, sendIt) : sendIt();
    }
    if (
      scoped &&
      dismissed !== true &&
      question.answeredAt === undefined &&
      (!holdsOnlyScopedMessages(found.state, chatId, live?.turnId) ||
        !scoped.accepts(question) ||
        markedForPerson(question))
    )
      throw asyncAnswerRefusal('person_here_required', PERSON_HERE_MESSAGE);
    const repeatsOwnAnswer = repeatsAnswer(question);
    const named = !agent && mayLearnAnswerOwner(context, pairedSender);
    const expected = params.expectedRevision !== undefined &&
      !repeatsOwnAnswer && { expectedRevision: params.expectedRevision };
    let agentReceipt: AgentAnswerReceipt | undefined;
    if (agent) {
      if (await personOnlyForAgents(repository, found.scope, question))
        throw new CanopyOperationError({
          kind: 'permission_denied',
          message: PERSON_HERE_MESSAGE,
          details: { reason: 'person_here_required' },
          retry: { kind: 'never' },
        });
      const fingerprint = agentAnswerFingerprint(
        found.scope,
        chatId,
        question,
        answers,
        agent,
      );
      const replayed = await agentAnswerReplay(
        repository,
        found.scope,
        chatId,
        agent.commandId,
        fingerprint,
      );
      if (replayed) return replayed;
      agentReceipt = {
        agentSent: agent.agentSent,
        commandId: agent.commandId,
        fingerprint: fingerprint ?? UNMATCHED_AGENT_ANSWER,
      };
    }
    if (
      (question.answeredAt !== undefined && !repeatsOwnAnswer) ||
      (dismissed !== true &&
        question.delivery !== 'async' &&
        !waits.isOpen(questionId))
    )
      throw agent
        ? questionError(
            'failed_precondition',
            'core.chat.question.invalidState',
            'The question is already settled.',
            { reason: QUESTION_NOT_OPEN_REASON },
          )
        : alreadySettled(question, named);
    if (
      !repeatsOwnAnswer &&
      questionIdIsShared(found.state.tabsFile.pendingQuestions, questionId)
    )
      throw questionError(
        'failed_precondition',
        'core.chat.question.invalidState',
        REASON_QUESTION_SHARED,
      );
    if (
      dismissed === true &&
      !waits.liveScope?.(questionId) &&
      mainHostedRunAsks(found.state, chatId, questionId)
    )
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.chat.question.invalidState',
        message: 'The desktop app holds this question; settle it there.',
        details: { reason: 'main_hosted_question' },
        retry: { kind: 'never' },
      });
    if (dismissed !== true && question.delivery === 'async') {
      const send = options.sendAsyncAnswer;
      if (params.launchIntent === undefined || !send)
        throw executionUncomposed(ASYNC_ANSWER_UNSERVED);
      if (pairedSender && isBotProjectId(found.scope.projectId))
        throw asyncAnswerRefusal('bot_chat', BOT_ANSWER_MESSAGE);
      if (answerKey === undefined)
        throw canopyInvalidArgumentError(
          'An answer sent as a message needs a command ID.',
        );
      const ordered = asyncAnswers(question, answers ?? {});
      const launchIntent = params.launchIntent;
      const answerRun = async (): Promise<QuestionResult> => {
        let sent: Awaited<ReturnType<DaemonChatAsyncAnswerSend>>;
        try {
          if (context.lease) context.signal.throwIfAborted();
          sent = await send({
            ...(context.lease && { leaseId: context.lease.leaseId }),
            scope: found.scope,
            chatId,
            questionId,
            answers: ordered,
            ...expected,
            commandId: answerKey,
            launchIntent,
            ...(pairedSender && { pairedSender }),
            ...(params.mainHosted && { mainHosted: true as const }),
          });
        } catch (error) {
          if (
            error instanceof CanopyOperationError &&
            error.payload.kind === 'conflict' &&
            error.payload.message === REASON_KEY_REUSED
          )
            throw asyncAnswerRefusal('key_reused', REASON_KEY_REUSED);
          throw error;
        }
        const { outcome, reason } = sent.result;
        if (outcome === 'not_found')
          throw questionError(
            'not_found',
            'core.chat.question.notFound',
            'The question was not found.',
          );
        if (outcome === 'rejected')
          throw reason === REASON_READ_ONLY
            ? asyncAnswerRefusal('chat_read_only', reason)
            : reason === REASON_NOT_SAVED
              ? asyncAnswerRefusal('not_saved', reason)
              : asyncAnswerRefusal(
                  'send_refused',
                  reason ?? 'The answer was not sent.',
                );
        if (outcome === 'conflict')
          throw reason === REASON_KEY_REUSED
            ? asyncAnswerRefusal('key_reused', reason)
            : asyncAnswerRefusal('chat_changed', reason ?? REASON_CHAT_CHANGED);
        if (outcome !== 'applied' && outcome !== 'already_applied')
          throw asyncAnswerRefusal(
            'send_refused',
            reason ?? 'The answer was not sent.',
          );
        return asyncAnswerResult(
          repository,
          found.scope,
          chatId,
          questionId,
          {
            messageId: asyncAnswerMessageId(answerKey),
            outcome,
            ...(sent.queued !== undefined && { queued: sent.queued }),
            ...(sent.result.launchReceipt && {
              launchReceipt: sent.result.launchReceipt,
            }),
          },
          named,
        );
      };
      return options.admitScope
        ? options.admitScope(found.scope, answerRun)
        : answerRun();
    }
    if (!waits.settle)
      throw executionUncomposed(
        'Settling a question requires live turn execution, which is not composed on this daemon.',
      );
    const settle = waits.settle;
    const pairedCheck = options.pairedAnswerCheck;
    if (pairedSender && !pairedCheck)
      throw executionUncomposed(PAIRED_CHECK_UNCOMPOSED);
    const assertOpen =
      scoped &&
      ((): void => {
        scoped.assertLive();
        if (Date.parse(context.metadata.deadlineAt ?? '') <= Date.now())
          throw canopyDeadlineExceededError();
        if (context.signal.aborted) throw canopyCancelledError();
      });
    const run = async (): Promise<QuestionResult> => {
      assertOpen?.();
      return await settle({
        scope: found.scope,
        chatId,
        question,
        response:
          dismissed === true
            ? { kind: 'dismiss' }
            : { kind: 'answer', answers: answers ?? {} },
        context,
        named,
        ...expected,
        ...(pairedSender &&
          pairedCheck && {
            pairedCheck: (): Promise<void> => pairedCheck(pairedSender),
          }),
        ...(assertOpen && { beforePublish: assertOpen }),
        ...(agentReceipt && { agent: agentReceipt }),
      });
    };
    return options.admitScope ? options.admitScope(found.scope, run) : run();
  };

  const deliveryFingerprint = (
    scope: ScopeKey,
    { _meta: _ignored, scope: _wire, ...params }: DeliveryParams,
  ): string => {
    void _ignored;
    void _wire;
    return createHash('sha256')
      .update(
        stableStringify(['core.chat.inputDelivery.action', scope, params]),
      )
      .digest('hex');
  };

  const answered = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    { commandId }: DeliveryParams,
    reason: string | null,
  ): Promise<DeliveryResult> => ({
    commandId,
    revision: await repository.getRevision(scope),
    ...(reason === null
      ? { outcome: 'conflict' as const, reason: STALE_ROW }
      : { outcome: 'rejected' as const, reason }),
  });

  const pressed = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    { commandId, rowId }: DeliveryParams,
    fingerprint: string,
  ): Promise<DeliveryResult | undefined> => {
    const receipt = await repository.getReceipt(scope, commandId);
    if (!receipt) return undefined;
    if (receipt.queueRequestFingerprint !== fingerprint)
      throw new CanopyOperationError({
        kind: 'conflict',
        message: 'This idempotency key was used with other parameters.',
        retry: { kind: 'never' },
      });
    return {
      commandId,
      revision: await repository.getRevision(scope),
      outcome: 'applied',
      entityId: rowId,
    };
  };

  const changeRow = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    params: RowEdit,
  ): Promise<DeliveryResult> => {
    const { chatId, rowId, rowRevision, commandId, editToken } = params;
    const fingerprint = deliveryFingerprint(scope, params);
    const commit = await repository
      .transactWith(
        scope,
        (current) => {
          const found = deliveryRowOf(current, chatId, rowId);
          if (!found || found.row.revision !== rowRevision)
            throw new RowChangeRefused(null);
          const { ledger, row } = found;
          const refusal = rowChangeRefusal(row, scope, params);
          if (refusal !== undefined) throw new RowChangeRefused(refusal);
          if (
            editToken !== undefined &&
            params.action !== 'edit' &&
            params.action !== 'dismiss' &&
            row.editToken !== editToken
          )
            throw new RowChangeRefused(null);
          const changed = changedRow(row, params, (options.now ?? Date.now)());
          return [
            {
              type: 'tab.metadata_patched',
              tabId: chatId,
              patch: {
                inputDelivery: {
                  ...ledger,
                  rows: ledger.rows.map((each) =>
                    each === row
                      ? { ...changed.row, revision: row.revision + 1 }
                      : each,
                  ),
                },
              },
            },
            ...(changed.reopenedQuestionId === undefined
              ? []
              : reopenAsyncQuestionMutations(
                  current.tabsFile.pendingQuestions,
                  chatId,
                  changed.reopenedQuestionId,
                )),
          ];
        },
        {
          source: 'renderer-command',
          mutationId: commandId,
          commandResult: {
            commandId,
            outcome: 'applied',
            entityId: rowId,
            queueRequestFingerprint: fingerprint,
          },
          chatIds: [chatId],
        },
      )
      .catch((error: unknown) => {
        if (error instanceof RowChangeRefused) return error;
        throw error;
      });
    if (commit instanceof RowChangeRefused)
      return answered(repository, scope, params, commit.reason);
    if (!commit.applied)
      return (
        (await pressed(repository, scope, params, fingerprint)) ??
        answered(repository, scope, params, null)
      );
    return {
      commandId,
      revision: commit.revision,
      outcome: 'applied',
      entityId: rowId,
    };
  };

  const requeueRow = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    params: DeliveryParams,
  ): Promise<DeliveryResult> => {
    const { chatId, rowId, rowRevision, commandId, action, text } = params;
    const fingerprint = deliveryFingerprint(scope, params);
    const replayed = await pressed(repository, scope, params, fingerprint);
    if (replayed) return replayed;
    const refuse = (reason: string | null): Promise<DeliveryResult> =>
      answered(repository, scope, params, reason);
    const found = deliveryRowOf(
      await readScope(repository, scope, chatId),
      chatId,
      rowId,
    );
    if (!found || found.row.revision !== rowRevision) return refuse(null);
    const { ledger, row } = found;
    if (row.state === 'uncertain') return refuse(RESEND_UNSAFE);
    if (params.editToken !== undefined && row.editToken !== params.editToken)
      return refuse(null);
    const target = underOwnWorktreeId({ ...scope, chatId });
    const payload = queueRequestForChat(row.payload, target);
    if (!payload) return refuse(ROW_FOREIGN);
    const held = rowChangeRefusal(
      {
        ...row,
        payload,
        state: row.state === 'editing' ? 'cancelled' : row.state,
      },
      target,
      { ...params, action: 'edit' },
    );
    if (held !== undefined) return refuse(held);
    const refusal = requeueRefusal(
      row,
      chatId,
      new ChatTurnLaunchAttemptsView(
        await repository.getTurnLaunchAttempts(scope),
        0,
      ),
    );
    if (refusal) return refuse(REQUEUE_REFUSED[refusal]);
    if (!options.requeue) return refuse(RESEND_UNSERVED);
    const { request, reopenedQuestionId } = withText(
      payload,
      action === 'resend-original'
        ? row.text
        : ((action === 'queue' ? undefined : text) ?? row.draft ?? row.text),
    );
    try {
      await options.requeue(
        request,
        rowId,
        {
          commandId,
          outcome: 'applied',
          entityId: rowId,
          queueRequestFingerprint: fingerprint,
        },
        ledger.epoch,
        row.origin,
        reopenedQuestionId,
        { rowRevision },
      );
    } catch (error) {
      if (error instanceof RequeueRefusedError)
        return refuse(
          error.refusal === 'changed' ? null : REQUEUE_REFUSED[error.refusal],
        );
      const message = error instanceof Error ? error.message : '';
      if (message === INPUT_UNAVAILABLE_TO_QUEUE) return refuse(null);
      if (message === QUEUE_BUSY_MESSAGE) return refuse(QUEUE_BUSY);
      throw error;
    }
    return (
      (await pressed(repository, scope, params, fingerprint)) ?? refuse(null)
    );
  };

  const deliveryAction = async (
    params: DeliveryParams,
    context: CanopyHandlerContext,
  ): Promise<DeliveryResult> => {
    requireDaemonOwner();
    if (
      params._meta.idempotencyKey !== params.commandId ||
      (context.metadata.idempotencyKey !== undefined &&
        context.metadata.idempotencyKey !== params.commandId)
    )
      throw canopyInvalidArgumentError(
        'Chat command id must match the idempotency key.',
      );
    const scope: ScopeKey = {
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
    };
    refuseUnlessThisComputer(context, ROW_HERE_MESSAGE);
    const repository = requireRepository();
    await confine(scope);
    const run = async (): Promise<DeliveryResult> => {
      const { action } = params;
      switch (action) {
        case 'cancel': {
          const found = deliveryRowOf(
            await readScope(repository, scope, params.chatId),
            params.chatId,
            params.rowId,
          );
          return answered(
            repository,
            scope,
            params,
            found?.row.revision === params.rowRevision ? CANCEL_UNSERVED : null,
          );
        }
        case 'resend':
        case 'resend-original':
        case 'queue':
          return requeueRow(repository, scope, params);
        case 'save': {
          const found = deliveryRowOf(
            await readScope(repository, scope, params.chatId),
            params.chatId,
            params.rowId,
          );
          return found?.row.state === 'editing' && found.row.editResubmits
            ? requeueRow(repository, scope, params)
            : changeRow(repository, scope, { ...params, action });
        }
        default:
          return changeRow(repository, scope, { ...params, action });
      }
    };
    return options.admitScope ? options.admitScope(scope, run) : run();
  };

  const resume = async (
    params: CoreChatTurnResumeParams,
    context: CanopyHandlerContext,
  ): Promise<ResumeResult> => {
    requireDaemonOwner();
    const scope: ScopeKey = {
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
    };
    await confine(scope);
    const target = { ...scope, chatId: params.chatId };
    let notContinued: string | undefined;
    const result: StoppedTurnResumeResult = await options.resumes.resume(
      { ...target, userMessageId: params.userMessageId },
      async (attemptId, isCurrent, executionId) => {
        const dispatched = await launch({
          scope,
          chatId: params.chatId,
          userMessageId: params.userMessageId,
          attemptId,
          isCurrent: () =>
            isCurrent() &&
            options.resumes.markDispatchStarted(
              target,
              params.userMessageId,
              attemptId,
              executionId,
            ),
          isOffered: isCurrent,
          ...(params.billing && { billing: params.billing }),
          context,
        }).catch((error: unknown) => {
          notContinued = coworkTurnNotContinuedShown(error);
          throw error;
        });
        return dispatched;
      },
    );
    return result.disposition === 'failed' && notContinued !== undefined
      ? { ...result, error: notContinued }
      : result;
  };

  const built = defineRuntimeModule({
    name: DAEMON_CHAT_LIVE_TURN_MODULE,
    plane: 'core',
    schemaRevisions: {
      'core.chat.question.respond': waits.settle
        ? CORE_CHAT_QUESTION_RESPOND_AGENT_START_REVISION
        : CORE_CHAT_QUESTION_RESPOND_SCHEMA_REVISION,
    },
    definitions: {
      queries: {},
      instructions: {
        'core.chat.inputDelivery.action':
          CORE_CHAT_INPUT_DELIVERY_INSTRUCTION_DEFINITIONS[
            'core.chat.inputDelivery.action'
          ],
        'core.chat.question.respond':
          CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS[
            'core.chat.question.respond'
          ],
        'core.chat.turn.resume':
          CORE_CHAT_TURN_RESUME_INSTRUCTION_DEFINITIONS[
            'core.chat.turn.resume'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.chat.inputDelivery.action': deliveryAction,
        'core.chat.question.respond': respond,
        'core.chat.turn.resume': resume,
      },
      streams: {},
    },
  });
  return options.admit ? options.admit(built) : built;
}
