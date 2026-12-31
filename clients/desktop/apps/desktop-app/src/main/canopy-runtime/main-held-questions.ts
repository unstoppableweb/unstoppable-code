import { runAgentHostWrite } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  IPC_CHANNELS,
  type ChatStateSnapshot,
  type McpQuestionAnswer,
  type PersistedPendingQuestion,
} from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_INGEST_GRANT,
  CORE_CHAT_PENDING_QUESTION_CONSUME_SCHEMA_REVISION,
  CoreChatPendingQuestionConsumeParamsSchema,
  type CanopyCallerDescriptor,
  type CanopySchemaOutput,
  type CoreChatPendingQuestion,
} from '@canopy/protocol/canopy-core';
import { openSecretForms } from '../agent-secrets/daemon-broker';
import { getDesktopChatWaits } from '../chat-waits/desktop-chat-waits';
import { canonicalDaemonChatScope } from '../lib/cowork-migration-map';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { sendToAllWindows } from '../lib/window-send';
import {
  clearAskUserRequestCancellation,
  isPendingRequestOpen,
  rejectRequest,
  resolveRequest,
  SESSION_LOST_REASON,
  wasRequestStopped,
} from '../mcp/pending-requests';
import { DAEMON_CHAT_INGEST_PLATFORMS } from './daemon-chat-ingest-route';
import {
  openDaemonChatSession,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { inOrder, type ChatTarget } from './ingest-route-support';
import {
  askingMainHostedTurn,
  noteMainHostedAnswerRemote,
} from './daemon-chat-provider-event-route';

const UPSERT = 'core.chat.pendingQuestion.upsert';
const CONSUME = 'core.chat.pendingQuestion.consume';

type QuestionScope = Pick<ChatTarget, 'projectId' | 'worktreeId'>;

export function chatQuestionsGoToDaemon(): boolean {
  return resolveDaemonChatRoute(DAEMON_CHAT_INGEST_PLATFORMS)() === 'daemon';
}

export interface MainHeldChatQuestion extends QuestionScope {
  readonly question: PersistedPendingQuestion;
  readonly turnRunId?: Promise<string>;
  readonly askedBy: string;
}

type ChatQuestionSettlement =
  | {
      readonly kind: 'answer';
      readonly answers: McpQuestionAnswer[];
      readonly remote: boolean;
      readonly mayStillAnswer?: () => boolean;
      readonly receipt?: string;
    }
  | { readonly kind: 'dismiss'; readonly receipt?: string };

export type ChatQuestionSettled =
  | 'settled'
  | 'already'
  | 'other'
  | 'over'
  | 'closed'
  | 'stopped'
  | 'unsaved'
  | 'withdrawn'
  | 'revoked';

interface HeldQuestion extends MainHeldChatQuestion {
  readonly shared: boolean;
  stored: boolean;
  saves: boolean;
  dropped: boolean;
  saved: boolean;
  stopped: boolean;
  withdrawn: boolean;
  settlement?: ChatQuestionSettlement;
  settling?: Promise<ChatQuestionSettled>;
  told?: Pick<ChatQuestionSettlement, 'kind' | 'receipt'>;
}

const heldQuestions = new Map<string, HeldQuestion>();
const MAX_FINISHED_QUESTIONS = 1_024;
const owed = new Set<HeldQuestion>();

function pruneFinished(): void {
  let extra = heldQuestions.size - MAX_FINISHED_QUESTIONS;
  for (const [requestId, held] of heldQuestions) {
    if (extra <= 0) return;
    if (isPendingRequestOpen(requestId) || owed.has(held)) continue;
    heldQuestions.delete(requestId);
    extra -= 1;
  }
}

export function mainHeldChatQuestion(
  questionId: string,
  chatId?: string,
): MainHeldChatQuestion | undefined {
  return (
    heldQuestions.get(questionId) ??
    (chatId === undefined
      ? undefined
      : [...heldQuestions.values()]
          .reverse()
          .find(
            ({ question }) =>
              question.chatId === chatId && question.toolUseId === questionId,
          ))
  );
}

export function isChatQuestionSettled(requestId: string): boolean {
  return heldQuestions.get(requestId)?.settling !== undefined;
}

function openPrivateChatQuestions(
  scope: QuestionScope,
): PersistedPendingQuestion[] {
  const wanted = canonicalDaemonChatScope(scope);
  const prompts = [...heldQuestions.values()]
    .filter(
      (held) =>
        !held.shared &&
        held.settling === undefined &&
        held.projectId === wanted.projectId &&
        held.worktreeId === wanted.worktreeId,
    )
    .map(({ question }) => question);
  return [...prompts, ...openSecretForms(wanted)].filter(({ requestId }) =>
    isPendingRequestOpen(requestId),
  );
}

export function withPrivateChatQuestions(
  state: ChatStateSnapshot,
  caller: CanopyCallerDescriptor,
): ChatStateSnapshot {
  if (remoteBridgeOfCaller(caller) !== null) return state;
  const shown = new Set(state.tabsFile.tabs.map(({ id }) => id));
  const own = openPrivateChatQuestions(state).filter(({ chatId }) =>
    shown.has(chatId),
  );
  if (own.length === 0) return state;
  return {
    ...state,
    tabsFile: {
      ...state.tabsFile,
      pendingQuestions: [...(state.tabsFile.pendingQuestions ?? []), ...own],
    },
  };
}

function daemonQuestion(
  question: PersistedPendingQuestion,
): CoreChatPendingQuestion {
  return {
    requestId: question.requestId,
    questions: question.questions.map((item) => ({
      ...(item.id !== undefined && { id: item.id }),
      ...(item.header !== undefined && { header: item.header }),
      question: item.question,
      options: item.options,
      ...(item.multiSelect !== undefined && { multiSelect: item.multiSelect }),
      ...(item.optionDescriptions !== undefined && {
        optionDescriptions: item.optionDescriptions,
      }),
      ...(item.allowOther !== undefined && { allowOther: item.allowOther }),
      ...(item.keepTextOnPick !== undefined && {
        keepTextOnPick: item.keepTextOnPick,
      }),
      ...(item.control !== undefined && { control: item.control }),
      ...(item.required !== undefined && { required: item.required }),
      ...(item.placeholder !== undefined && { placeholder: item.placeholder }),
    })),
    ...(question.toolUseId !== undefined && { toolUseId: question.toolUseId }),
    ...(question.questionOwner !== undefined && {
      questionOwner: question.questionOwner,
    }),
  };
}

const refusedAsk = (message: string): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'failed_precondition',
    message,
    retry: { kind: 'never' },
  });

const QUESTION_WRITE = { limitMs: 10_000 };

const DEFINITE_REFUSALS: ReadonlySet<string> = new Set([
  'invalid_argument',
  'not_found',
  'permission_denied',
  'failed_precondition',
  'conflict',
  'capability_unavailable',
]);

type WriteOutcome =
  | { readonly kind: 'done'; readonly value: unknown }
  | {
      readonly kind: 'refused' | 'unsent' | 'unknown';
      readonly error: unknown;
    };

type Send = (
  client: ElectronDaemonClient,
  deadlineAt: string,
) => Promise<unknown>;

async function writeOnce(
  operation: string,
  send: Send,
  beforeSend?: () => void,
): Promise<WriteOutcome> {
  const { limitMs } = QUESTION_WRITE;
  let sent = false;
  let abandoned = false;
  let stopped: { readonly error: unknown } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new CanopyOperationError({
    kind: 'unavailable',
    message: 'The background service did not answer in time.',
    retry: { kind: 'same_idempotency_key' },
  });
  const work = runAgentHostWrite({
    operation,
    daemon: async (attempt) => {
      const client = await openDaemonChatSession('electron-main:chat-ingest', [
        CORE_CHAT_INGEST_GRANT,
      ]);
      attempt.markReached();
      try {
        if (abandoned) throw late;
        beforeSend?.();
      } catch (error) {
        stopped = { error };
        throw error;
      }
      attempt.markDispatched();
      sent = true;
      try {
        return await send(client, new Date(Date.now() + limitMs).toISOString());
      } catch (error) {
        if (client.signal?.aborted) throw new CanopyOutcomeUnknownError();
        throw error;
      }
    },
  });
  void work.catch(() => undefined);
  try {
    const value = await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abandoned = true;
          reject(late);
        }, limitMs + 500);
        timer.unref?.();
      }),
    ]);
    return { kind: 'done', value };
  } catch (failure) {
    if (stopped) return { kind: 'unsent', error: stopped.error };
    const error =
      failure instanceof CanopyOutcomeUnknownError
        ? failure
        : typedChatDaemonError(failure);
    if (!sent) return { kind: 'unsent', error };
    return {
      kind:
        error instanceof CanopyOperationError &&
        DEFINITE_REFUSALS.has(error.payload.kind)
          ? 'refused'
          : 'unknown',
      error,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function writeQuestion(
  ...write: Parameters<typeof writeOnce>
): Promise<WriteOutcome & { readonly maybe: boolean }> {
  const first = await writeOnce(...write);
  if (first.kind !== 'unknown')
    return { ...first, maybe: first.kind === 'done' };
  return { ...(await writeOnce(...write)), maybe: true };
}

function oneAtATime<T>(
  { projectId, worktreeId, question }: MainHeldChatQuestion,
  run: () => Promise<T>,
): Promise<T> {
  return inOrder(
    JSON.stringify(['question', projectId, worktreeId, question.chatId]),
    run,
  );
}

type SavedSettlement = NonNullable<
  CanopySchemaOutput<
    typeof CoreChatPendingQuestionConsumeParamsSchema
  >['settlement']
>;

function settlementOf(
  { questions }: PersistedPendingQuestion,
  settlement: ChatQuestionSettlement | undefined,
): SavedSettlement | undefined {
  if (settlement?.kind !== 'answer') return undefined;
  const saved = {
    kind: 'answered',
    answers: settlement.answers.map((answer, index) => {
      const asked =
        answer.questionId === undefined
          ? questions[index]
          : questions.find(({ id }) => id === answer.questionId);
      const hides = !asked || asked.secret === true;
      return {
        ...(answer.questionId !== undefined && {
          questionId: answer.questionId,
        }),
        question: answer.question,
        selectedOptions: [...answer.selectedOptions],
        ...(answer.freeformText !== undefined && {
          freeformText:
            answer.freeformText && hides ? '[hidden]' : answer.freeformText,
        }),
      };
    }),
    ...(settlement.remote && { remoteAnswer: true }),
  };
  return CoreChatPendingQuestionConsumeParamsSchema.shape.settlement.safeParse(
    saved,
  ).data;
}

export function answerCanBeSaved(
  question: PersistedPendingQuestion,
  answers: McpQuestionAnswer[],
): boolean {
  return (
    settlementOf(question, { kind: 'answer', answers, remote: true }) !==
    undefined
  );
}

const savesAnswers = ({
  manifest,
}: Partial<Pick<ElectronDaemonClient, 'manifest'>>): boolean =>
  (manifest?.schemaRevisions?.get(CONSUME) ?? 1) >=
  CORE_CHAT_PENDING_QUESTION_CONSUME_SCHEMA_REVISION;

async function writeConsume(
  held: HeldQuestion,
  beforeSend?: () => void,
): Promise<WriteOutcome & { readonly maybe: boolean }> {
  const { projectId, worktreeId, question } = held;
  const { chatId, requestId } = question;
  const turnRunId = await held.turnRunId;
  if (turnRunId === undefined)
    throw refusedAsk('The background service holds no copy of this question.');
  const settlement = settlementOf(question, held.settlement);
  let sentAnswer = false;
  const outcome = await writeQuestion(
    CONSUME,
    (client, deadlineAt) => {
      sentAnswer = settlement !== undefined && savesAnswers(client);
      return client.instruction(CONSUME, {
        scope: { projectId, worktreeId },
        chatId,
        turnRunId,
        requestId,
        ...(sentAnswer && { settlement }),
        _meta: {
          idempotencyKey: `question-consume:${chatId}:${requestId}`,
          deadlineAt,
        },
      });
    },
    beforeSend,
  );
  if (
    sentAnswer &&
    outcome.kind === 'done' &&
    Reflect.get(Object(outcome.value), 'consumed') === 'retained'
  )
    held.saved = true;
  return outcome;
}

const OWED_RETRY_MS = [5_000, 30_000, 120_000, 600_000] as const;
let owedTries = 0;
let owedTimer: ReturnType<typeof setTimeout> | undefined;

function owe(held: HeldQuestion): void {
  if (owed.size === 0) {
    owedTries = 0;
    logMainProcessWarn(
      '[chat] A question could not be closed in the background service. It is tried again.',
    );
  }
  owed.add(held);
  scheduleOwed();
}

function scheduleOwed(): void {
  if (owedTimer !== undefined || owed.size === 0) return;
  const wait = OWED_RETRY_MS[Math.min(owedTries, OWED_RETRY_MS.length - 1)];
  owedTries += 1;
  owedTimer = setTimeout(retryOwed, wait);
  owedTimer.unref?.();
}

function retryOwed(): void {
  clearTimeout(owedTimer);
  owedTimer = undefined;
  for (const held of [...owed]) {
    owed.delete(held);
    void oneAtATime(held, () => closeRow(held));
  }
}

function daemonAnswered(): void {
  if (owed.size > 0) retryOwed();
}

async function closeRow(held: HeldQuestion): Promise<void> {
  if (!held.stored) return;
  rowWritten(held, await writeConsume(held).catch(() => undefined));
}

function rowWritten(
  held: HeldQuestion,
  outcome: WriteOutcome | undefined,
): void {
  if (outcome?.kind !== 'done' && outcome?.kind !== 'refused') return owe(held);
  held.stored = false;
  pruneFinished();
  if (outcome.kind === 'done') daemonAnswered();
}

function drop(held: HeldQuestion): void {
  if (held.dropped) return;
  held.dropped = true;
  if (held.shared) void oneAtATime(held, () => closeRow(held));
  else
    sendToAllWindows(IPC_CHANNELS.mcpExpireAskUser, {
      requestId: held.question.requestId,
    });
}

const ANSWER_WITHDRAWN = 'answer_withdrawn';

const watchedWaits = new WeakSet<object>();

function watchWaits(): void {
  const waits = getDesktopChatWaits();
  if (watchedWaits.has(waits)) return;
  watchedWaits.add(waits);
  waits.observe({
    opened: (): void => undefined,
    settled: ({ waitId, status, reason }): void => {
      const held = heldQuestions.get(waitId);
      if (!held) return;
      if (status === 'cancelled') {
        if (reason === ANSWER_WITHDRAWN) held.withdrawn = true;
        else if (reason !== SESSION_LOST_REASON || wasRequestStopped(waitId))
          held.stopped = true;
      }
      if (status !== 'answered') drop(held);
    },
  });
}

export function settleHeldChatQuestion(
  requestId: string,
  settlement: ChatQuestionSettlement,
): Promise<ChatQuestionSettled> {
  const held = heldQuestions.get(requestId);
  if (!held) return Promise.resolve('closed');
  if (held.settling)
    return held.settling.then((first) => {
      if (first === 'unsaved') return first;
      return held.told
        ? laterThan(held.told, settlement)
        : settleHeldChatQuestion(requestId, settlement);
    });
  if (!isPendingRequestOpen(requestId))
    return Promise.resolve(tooLate(held, settlement));
  held.settlement = settlement;
  const resumeTimeout = getDesktopChatWaits().holdTimeout(requestId);
  held.settling = settle(held, settlement, resumeTimeout).then((settled) => {
    if (!held.told) held.settling = undefined;
    return settled;
  });
  return held.settling;
}

function laterThan(
  told: NonNullable<HeldQuestion['told']>,
  { receipt }: ChatQuestionSettlement,
): ChatQuestionSettled {
  if (receipt !== undefined && told.receipt === receipt) return 'already';
  return told.kind === 'answer' ? 'other' : 'over';
}

function tooLate(
  held: HeldQuestion,
  settlement: ChatQuestionSettlement,
): ChatQuestionSettled {
  if (held.told) return laterThan(held.told, settlement);
  if (settlement.kind === 'answer') {
    if (held.stopped) return 'stopped';
    return held.withdrawn ? 'withdrawn' : 'closed';
  }
  held.told = { kind: 'dismiss', receipt: settlement.receipt };
  return 'settled';
}

export function takeLateAnswer(requestId: string): boolean {
  const held = heldQuestions.get(requestId);
  if (!held || held.told) return false;
  held.told = { kind: 'answer' };
  return true;
}

function reopen(
  held: HeldQuestion,
  settlement: ChatQuestionSettlement,
  resumeTimeout: () => void,
  why: 'unsaved' | 'revoked',
): ChatQuestionSettled {
  const { requestId } = held.question;
  held.settlement = undefined;
  held.dropped = false;
  if (!isPendingRequestOpen(requestId)) {
    drop(held);
    return tooLate(held, settlement);
  }
  resumeTimeout();
  return isPendingRequestOpen(requestId) ? why : tooLate(held, settlement);
}

async function settle(
  held: HeldQuestion,
  settlement: ChatQuestionSettlement,
  resumeTimeout: () => void,
): Promise<ChatQuestionSettled> {
  const { question } = held;
  const { requestId } = question;
  const unpaired = (): boolean =>
    settlement.kind === 'answer' && settlement.mayStillAnswer?.() === false;
  if (held.shared && settlementOf(question, settlement)) {
    held.dropped = true;
    const outcome = await oneAtATime(held, async () =>
      held.stored && held.saves
        ? writeConsume(held, () => {
            if (unpaired())
              throw refusedAsk('The device that answered is no longer paired.');
          })
        : undefined,
    );
    if (outcome && outcome.kind !== 'done' && !outcome.maybe)
      return reopen(
        held,
        settlement,
        resumeTimeout,
        unpaired() ? 'revoked' : 'unsaved',
      );
    const remote = settlement.kind === 'answer' && settlement.remote;
    if (outcome && (unpaired() || (remote && !held.saved))) {
      const why = unpaired() ? 'revoked' : 'withdrawn';
      held.settlement = undefined;
      rowWritten(held, outcome);
      return rejectRequest(requestId, ANSWER_WITHDRAWN)
        ? why
        : tooLate(held, settlement);
    }
    if (outcome) rowWritten(held, outcome);
    else held.dropped = false;
  }
  if (unpaired()) return reopen(held, settlement, resumeTimeout, 'revoked');
  if (settlement.kind === 'answer' && settlement.remote) {
    if (!held.saved) return reopen(held, settlement, resumeTimeout, 'unsaved');
    noteMainHostedAnswerRemote(
      {
        projectId: held.projectId,
        worktreeId: held.worktreeId,
        chatId: question.chatId,
      },
      held.askedBy,
    );
  }
  const heard =
    settlement.kind === 'answer'
      ? resolveRequest(requestId, settlement.answers)
      : rejectRequest(requestId, 'cancelled');
  if (heard)
    held.told = {
      kind: settlement.kind,
      ...(held.shared && { receipt: settlement.receipt }),
    };
  if (!held.shared) held.settlement = undefined;
  drop(held);
  return heard ? 'settled' : tooLate(held, settlement);
}

export function upsertChatPendingQuestion(
  scope: QuestionScope,
  question: PersistedPendingQuestion,
  inProcess: () => Promise<void>,
  beforeSend?: () => void,
  daemonTurnMessageId?: string,
): Promise<void> {
  if (!chatQuestionsGoToDaemon()) return inProcess();
  const { projectId, worktreeId } = canonicalDaemonChatScope(scope);
  const { chatId, requestId } = question;
  if (question.questions.some((item) => item.secretRequest !== undefined))
    return Promise.reject(
      refusedAsk('A secret prompt is answered only in its own form.'),
    );
  const asking =
    daemonTurnMessageId === undefined
      ? (askingMainHostedTurn({ ...scope, chatId }) ??
        askingMainHostedTurn({ projectId, worktreeId, chatId }))
      : undefined;
  const askedBy = daemonTurnMessageId ?? asking?.userMessageId;
  if (askedBy === undefined)
    return Promise.reject(
      refusedAsk('No turn of this chat asks this question.'),
    );
  const held: HeldQuestion = {
    projectId,
    worktreeId,
    question,
    ...(asking && { turnRunId: asking.turnRunId }),
    askedBy,
    shared:
      asking !== undefined &&
      !question.questions.some((item) => item.secret === true),
    stored: false,
    saves: false,
    dropped: false,
    saved: false,
    stopped: false,
    withdrawn: false,
  };
  watchWaits();
  heldQuestions.set(requestId, held);
  pruneFinished();
  if (!held.shared || !asking)
    return Promise.resolve().then(() => beforeSend?.());
  return oneAtATime(held, async () => {
    const turnRunId = await asking.turnRunId;
    const outcome = await writeQuestion(
      UPSERT,
      (client, deadlineAt) => {
        held.saves = savesAnswers(client);
        return client.instruction(UPSERT, {
          scope: { projectId, worktreeId },
          chatId,
          turnRunId,
          question: daemonQuestion(question),
          _meta: {
            idempotencyKey: `question:${chatId}:${requestId}`,
            deadlineAt,
          },
        });
      },
      beforeSend,
    );
    held.stored = outcome.maybe;
    if (outcome.kind === 'done') return daemonAnswered();
    if (held.settling) return;
    drop(held);
    throw outcome.error;
  });
}

export async function consumeChatPendingQuestion(
  requestId: string,
  inProcess: () => Promise<void>,
): Promise<void> {
  if (!chatQuestionsGoToDaemon()) return inProcess();
  const held = heldQuestions.get(requestId);
  if (held) drop(held);
  clearAskUserRequestCancellation(requestId);
}

export function resetHeldChatQuestionsForTests(): void {
  heldQuestions.clear();
  owed.clear();
  clearTimeout(owedTimer);
  owedTimer = undefined;
  owedTries = 0;
}
