import { AsyncLocalStorage } from 'node:async_hooks';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import type {
  ChatCommand,
  ChatCommandRequest,
  ChatCommandResult,
  ChatSendMessageRequest,
  ChatStateCommandPort,
  ChatStateSnapshot,
} from '@canopy/desktop-shared/types';
import type {
  CanopyCallerDescriptor,
  CanopyInstructionParams,
  CanopyInstructionResult,
  CoreChatTurnLaunchIntent,
} from '@canopy/protocol/canopy-core';
import { CORE_CHAT_HOSTED_TURN_BASE_FIELDS } from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import { isOllamaModel } from '@canopy/execution-engine/model-catalog';
import { MainHostedPromptNotSentError } from './main-hosted-prompts';
import {
  answerNotCarried,
  answerOnPickedRoute,
  withAnswerPayer,
  withoutAnswerPayer,
} from './daemon-answer-turn';
import type * as DaemonBotTurnModule from '../app-advisor/daemon-bot-turn';
import type * as MainHostedPeerModule from './daemon-chat-main-hosted-peer';

type QuestionCommand = Extract<
  ChatCommand,
  { type: 'chat.answer_question' | 'chat.dismiss_question' }
>;
type AnswerCommand = Extract<QuestionCommand, { type: 'chat.answer_question' }>;
export type QuestionCommandRequest = ChatCommandRequest & {
  command: QuestionCommand;
};
type AnswerCommandRequest = ChatCommandRequest & { command: AnswerCommand };
type SendParams = CanopyInstructionParams<'core.chat.message.send'>;
type SendResult = CanopyInstructionResult<'core.chat.message.send'>;
type Chat = Pick<ChatSendMessageRequest, 'projectId' | 'worktreeId' | 'chatId'>;

const readState = (
  port: QuestionCommandOptions['port'],
  { projectId, worktreeId }: Pick<Chat, 'projectId' | 'worktreeId'>,
): Promise<ChatStateSnapshot> => port.getState({ projectId, worktreeId });

export const ANSWER_WAITS_MS = {
  reservation: 10_000,
  handoff: 10_000,
  step: 50,
};

function stepsWithin(limitMs: number): () => Promise<boolean> {
  const end = Date.now() + limitMs;
  return async () => {
    if (Date.now() >= end) return false;
    await new Promise((resolve) => setTimeout(resolve, ANSWER_WAITS_MS.step));
    return true;
  };
}

export function isQuestionCommandRequest(
  request: ChatCommandRequest,
): request is QuestionCommandRequest {
  return (
    request.command.type === 'chat.answer_question' ||
    request.command.type === 'chat.dismiss_question'
  );
}

interface HeldAnswer {
  readonly message: ChatSendMessageRequest;
  readonly intent: CoreChatTurnLaunchIntent | undefined;
  readonly save: (params: SendParams) => Promise<SendResult>;
  readonly beforeClaim: () => Promise<void>;
  readonly handedOver: () => void;
}

const sending = new AsyncLocalStorage<HeldAnswer>();

export function heldAsyncAnswer(
  request: ChatSendMessageRequest,
): HeldAnswer | undefined {
  const held = sending.getStore();
  return held &&
    held.message.userMessageId === request.userMessageId &&
    held.message.chatId === request.chatId &&
    held.message.worktreeId === request.worktreeId &&
    held.message.projectId === request.projectId &&
    held.message.asyncQuestionId === request.asyncQuestionId &&
    held.message.text === request.text
    ? held
    : undefined;
}

interface AnswerRecord {
  readonly content: string;
  readonly begunHere: boolean;
  readonly saved: boolean;
  readonly claimedInMain: boolean;
  readonly delivered: boolean;
}
const MAX_RECORDS = 1_024;
const records = new Map<string, AnswerRecord>();

export function forgetAnswersForTests(): void {
  records.clear();
}

const commandKey = ({
  projectId,
  worktreeId,
  commandId,
}: ChatCommandRequest): string =>
  JSON.stringify([projectId, worktreeId, commandId]);

const contentOf = (command: QuestionCommand): string =>
  JSON.stringify([
    command.type,
    command.chatId,
    command.questionId,
    command.type === 'chat.answer_question' &&
      command.answers.map(({ questionId, selectedOptions, freeformText }) => [
        questionId ?? null,
        selectedOptions,
        freeformText ?? null,
      ]),
  ]);

const running = new Map<
  string,
  { readonly content: string; readonly settled: Promise<ChatCommandResult> }
>();

function refusalReason(error: unknown): string | undefined {
  if (!(error instanceof CanopyOperationError)) return undefined;
  const { details } = error.payload;
  const reason: unknown =
    typeof details === 'object' && details !== null
      ? Reflect.get(details, 'reason')
      : undefined;
  return typeof reason === 'string' ? reason : undefined;
}

function lostReply(error: unknown): boolean {
  return (
    error instanceof CanopyOutcomeUnknownError ||
    (error instanceof CanopyOperationError &&
      error.runtimeCause instanceof CanopyOutcomeUnknownError)
  );
}

const cardSettled = (error: unknown): boolean =>
  refusalReason(error) === 'already_settled';

const NONE_SAVED: ReadonlySet<string | undefined> = new Set([
  'answer_retired',
  'chat_read_only',
  'chat_changed',
  'chat_busy',
  'split_locked',
]);

const NOT_SENT = 'Your answer was not sent. Answer the question again.';
const GOT_STRICTER =
  "This chat's settings changed while your answer was being sent. Send it again.";
const ALREADY_ANSWERED = 'The question is already answered.';
const SETTINGS_MOVED =
  "This chat's settings changed while your answer was being prepared. Send it again.";
const VARIABLES_UNREACHED =
  "The environment variables from your Settings cannot be used while this chat's tools are off.";
const FORK_UNSENT =
  'This forked chat has no message of its own yet. Send it one, then answer the question.';
const MAX_MOVED_SAVES = 3;
const NEVER_STARTED: ReadonlySet<string | undefined> = new Set([
  'answer_retired',
  'stopped_before_handoff',
]);

class AnswerNotSent extends Error {
  constructor(why: unknown) {
    super(!lostReply(why) && why instanceof Error ? why.message : NOT_SENT);
    this.name = 'AnswerNotSent';
  }
}

const withoutNote = (why: unknown): unknown =>
  why instanceof MainHostedPromptNotSentError ? new Error(NOT_SENT) : why;

const outcomeUnknown = (): CanopyOutcomeUnknownError =>
  new CanopyOutcomeUnknownError();

const NO_ANSWER_KINDS: ReadonlySet<string> = new Set([
  'unavailable',
  'deadline_exceeded',
  'cancelled',
  'internal',
]);

const unanswered = (error: unknown): boolean =>
  lostReply(error) ||
  refusalReason(error) === 'not_saved' ||
  !(error instanceof CanopyOperationError) ||
  (error.payload.kind !== 'unavailable' &&
    NO_ANSWER_KINDS.has(error.payload.kind));

class AnswerEvidence {
  private standing: 'none' | 'maybe' | 'saved';
  unanswered: boolean;
  private record: AnswerRecord | undefined;
  private readonly boundHere: boolean;

  constructor(
    private readonly key: string,
    private readonly content: string,
    private readonly cardOpen: boolean,
  ) {
    this.record = records.get(key);
    this.boundHere = this.record === undefined;
    this.standing = this.record?.saved
      ? 'saved'
      : this.record || !cardOpen
        ? 'maybe'
        : 'none';
    this.unanswered = this.mayStand;
  }

  get mayStand(): boolean {
    return this.standing !== 'none';
  }

  get delivered(): boolean {
    return this.record?.delivered === true;
  }

  get remembered(): boolean {
    return this.record !== undefined;
  }

  get claimIsTheWorkers(): boolean {
    return this.record?.begunHere === true && !this.record.claimedInMain;
  }

  private note(seen: Partial<AnswerRecord>): void {
    this.record = {
      content: this.content,
      begunHere: this.cardOpen,
      saved: false,
      claimedInMain: false,
      delivered: false,
      ...this.record,
      ...seen,
    };
    records.delete(this.key);
    records.set(this.key, this.record);
    const [oldest] = records.keys();
    if (records.size > MAX_RECORDS && oldest !== undefined)
      records.delete(oldest);
  }

  private forget(): void {
    this.record = undefined;
    records.delete(this.key);
  }

  async ask(save: () => Promise<Saved>): Promise<Saved> {
    this.note({});
    try {
      const saved = await save();
      this.standing = 'saved';
      this.unanswered = false;
      this.note({ saved: true });
      return saved;
    } catch (error) {
      const reason = refusalReason(error);
      if (unanswered(error)) {
        this.unanswered = true;
        if (this.standing === 'none') this.standing = 'maybe';
      } else if (NONE_SAVED.has(reason)) {
        this.unanswered = false;
        if (reason === 'answer_retired' || this.standing !== 'saved')
          this.standing = 'none';
      } else if (reason === 'key_reused') {
        this.unanswered = false;
        if (this.boundHere && !this.record?.saved) this.forget();
      }
      if (!this.mayStand) this.forget();
      throw error;
    }
  }

  claimingInMain(): void {
    this.note({ claimedInMain: true });
  }

  noteDelivered(): void {
    this.note({ delivered: true });
  }

  failure(error: unknown): unknown {
    if (this.mayStand && !(error instanceof AnswerNotSent))
      return outcomeUnknown();
    this.forget();
    return error;
  }
}

type Ending = 'delivered' | 'queued' | 'stopped';

function refusedResult(
  error: unknown,
  { commandId }: ChatCommandRequest,
  revision: number,
): ChatCommandResult {
  const settle = (
    outcome: ChatCommandResult['outcome'],
    reason?: string,
  ): ChatCommandResult => ({
    commandId,
    revision,
    outcome,
    ...(reason === undefined ? {} : { reason }),
  });
  if (lostReply(error)) throw error;
  if (error instanceof AnswerNotSent) return settle('rejected', error.message);
  if (error instanceof CanopyOperationError) {
    const { kind, message } = error.payload;
    if (cardSettled(error)) return settle('already_applied');
    if (kind === 'not_found') return settle('not_found');
    if (refusalReason(error) === 'chat_changed')
      return settle('conflict', message);
    if (NO_ANSWER_KINDS.has(kind)) throw error;
    return settle('rejected', message);
  }
  return settle(
    'rejected',
    error instanceof Error ? error.message : String(error),
  );
}

type StoredQuestion = NonNullable<
  ChatStateSnapshot['tabsFile']['pendingQuestions']
>[number];

function checkedAnswers(
  answers: AnswerCommand['answers'],
  stored: StoredQuestion | undefined,
): AnswerCommand['answers'] {
  if (!stored) return answers;
  if (answers.length !== stored.questions.length)
    throw new Error('Answer every question before submitting');
  return stored.questions.map((question, index) => {
    const answer = answers[index];
    if (
      !answer ||
      (answer.questionId !== undefined && answer.questionId !== question.id) ||
      answer.selectedOptions.length > 1 ||
      answer.selectedOptions.some(
        (option) => !question.options.includes(option),
      ) ||
      (!answer.selectedOptions.length && !answer.freeformText?.trim())
    )
      throw new Error('Invalid question answer');
    return { ...answer, questionId: question.id, question: question.question };
  });
}

function wireAnswers(
  answers: AnswerCommand['answers'],
  questions: readonly { readonly id?: string }[] = [],
): Record<string, { selectedOptions: string[]; freeformText?: string }> {
  return Object.fromEntries(
    answers.map(({ questionId, selectedOptions, freeformText }, index) => [
      questionId ?? questions[index]?.id ?? String(index),
      {
        selectedOptions,
        ...(freeformText === undefined ? {} : { freeformText }),
      },
    ]),
  );
}

async function botSelectionOf(
  asked: ChatSendMessageRequest,
): ReturnType<typeof DaemonBotTurnModule.daemonBotTurnSelection> {
  const [{ withMainHostedChatReads }, { daemonBotTurnSelection }] =
    await Promise.all([
      import('../lib/chat-tabs-reader'),
      import('../app-advisor/daemon-bot-turn'),
    ]);
  return withMainHostedChatReads(asked, () => daemonBotTurnSelection(asked));
}

async function answerMessage(
  port: QuestionCommandOptions['port'],
  request: AnswerCommandRequest,
  text: string,
  mainHosts: boolean,
): Promise<{
  message: ChatSendMessageRequest;
  route: 'daemon' | 'main';
  revision: number;
}> {
  const { chatId, questionId } = request.command;
  const chat = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatId,
    userMessageId: `answer-${request.commandId}`,
  };
  const [
    { readHostedTurnSettings },
    { instructionSavesSettled },
    { resolveCommittedChatApprovalMode },
    { resolveChatSendRoute },
    { hasPersistentEffort },
    { billedProviderFor, effectiveTabAiCreditsRouting },
    { variablesNeedApp },
  ] = await Promise.all([
    import('./daemon-chat-hosted-turn-settings'),
    import('../lib/instruction-saves'),
    import('../lib/chat-turn-approval-authority'),
    import('./daemon-chat-messaging-route'),
    import('../remote-control/host/persistent-effort-compatibility'),
    import('../agents/effective-ai-credits-routing'),
    import('./settings-agent-variables'),
  ]);
  await instructionSavesSettled(chat);
  const state = await readState(port, chat);
  const read = await readHostedTurnSettings(chat, { askOnce: true });
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  if (read.status !== 'read' || !tab)
    throw canopyCapabilityUnavailableError(
      "This chat's settings could not be read. Try again.",
    );
  if (read.model !== undefined && read.model !== (tab.model ?? null))
    throw canopyCapabilityUnavailableError(SETTINGS_MOVED);
  const { stored, unreadable } = read;
  if (
    unreadable.length > 0 ||
    CORE_CHAT_HOSTED_TURN_BASE_FIELDS.some(
      (field) => !read.answered.includes(field),
    )
  )
    throw canopyCapabilityUnavailableError();
  if (
    isBotProjectId(request.projectId) &&
    stored.claudeForkSessionOnNextSend === true
  )
    throw canopyCapabilityUnavailableError(FORK_UNSENT);
  const modelConfig = {
    ...stored.modelConfig,
    ...(tab.modelConfig?.speed && { speed: tab.modelConfig.speed }),
    ...(tab.thinkingLevel && { thinkingLevel: tab.thinkingLevel }),
  };
  const asked: ChatSendMessageRequest = {
    ...chat,
    text,
    initiationSource: 'user',
    model: tab.model,
    providerType: tab.providerType,
    executionHarness: tab.executionHarness,
    thinkingLevel: tab.thinkingLevel,
    ...(Object.keys(modelConfig).length > 0 ? { modelConfig } : {}),
    planMode: tab.planMode,
    interfaceMode: tab.interfaceMode,
    approvalMode: await resolveCommittedChatApprovalMode(chat, {
      askOnce: true,
    }),
    deferredToolsAllowed: stored.deferredToolsAllowed !== false,
    selectedRepoId: stored.selectedRepoId,
    codexProposalMode: stored.proposalMode,
    sdkSessionId: stored.sdkSessionId,
    codexReconstructionSeedId: stored.codexReconstructionSeedId,
  };
  if (hasPersistentEffort(asked)) throw canopyCapabilityUnavailableError();
  const { revision } = state;
  const choices = {
    pluginSelections: stored.pluginSelections,
    aiCreditsRouting: stored.aiCreditsRouting,
    subscriptionBillingOverride: stored.subscriptionBillingOverride,
  };
  const isBot = isBotProjectId(request.projectId);
  const botSelection = isBot ? await botSelectionOf(asked) : undefined;
  const named = { ...asked, ...botSelection };
  const needsVariables =
    !isBot &&
    (await variablesNeedApp(
      request.projectId,
      tab.executionHarness ?? tab.providerType,
      {
        ownKeyIsLent:
          tab.providerType !== 'ollama' && !isOllamaModel(tab.model),
      },
    ));
  const needsMain =
    mainHosts &&
    (needsVariables || tab.providerType === 'claude' || !tab.model);
  const onDaemon =
    botSelection !== undefined ||
    (!needsMain && resolveChatSendRoute()(isBot ? {} : named) === 'daemon');
  if (onDaemon && needsVariables)
    throw canopyCapabilityUnavailableError(VARIABLES_UNREACHED);
  const picked =
    isBot || needsVariables || (onDaemon && !mainHosts)
      ? undefined
      : await answerOnPickedRoute(
          { ...named, ...choices },
          mainHosts && !onDaemon && named.deferredToolsAllowed !== false,
        );
  if (picked && picked !== 'main') {
    const refusal = answerNotCarried(picked);
    if (refusal) throw refusal;
    return {
      route: 'daemon',
      revision,
      message: await withAnswerPayer(
        { ...picked, sessionApprovalRules: stored.sessionApprovalRules },
        tab,
      ),
    };
  }
  if (!onDaemon || picked === 'main')
    return {
      route: 'main',
      revision,
      message: {
        ...named,
        asyncQuestionId: questionId,
        modelSelectionMode: tab.modelSelectionMode,
        globalInstructionsSnapshot: stored.sdkSessionId
          ? stored.globalInstructionsSnapshot
          : undefined,
        pluginSelections: stored.pluginSelections,
        aiCreditsRouting: effectiveTabAiCreditsRouting(
          stored.aiCreditsRouting,
          billedProviderFor(stored.providerType, tab.executionHarness),
        ),
        subscriptionBillingOverride: stored.subscriptionBillingOverride,
      },
    };
  return {
    route: 'daemon',
    revision,
    message: await withAnswerPayer(
      {
        ...named,
        ...choices,
        ...(isBot && { pluginSelections: undefined }),
        sessionApprovalRules: stored.sessionApprovalRules,
      },
      tab,
    ),
  };
}

interface Saved {
  readonly result: SendResult;
  readonly withQueue: boolean;
}

class AnswerPress {
  saved: Saved | undefined;
  private outcome: SendResult['outcome'] | undefined;
  parkedAt = 0;
  launchOpen = false;
  private params: SendParams | undefined;
  private decidedAt: number | undefined;

  constructor(
    readonly message: ChatSendMessageRequest,
    readonly checked: boolean,
    readonly evidence: AnswerEvidence,
    private readonly send: (
      params: SendParams,
      decidedAt: number | undefined,
    ) => Promise<Saved>,
    private readonly settingsHold?: () => Promise<number>,
  ) {}

  get intent(): CoreChatTurnLaunchIntent | undefined {
    return this.params?.launchIntent;
  }

  readonly save = async (params: SendParams): Promise<SendResult> => {
    if (this.saved) return this.saved.result;
    if (!params.launchIntent) throw canopyCapabilityUnavailableError();
    if (this.settingsHold)
      return (await this.saveAsRead(params, this.settingsHold)).result;
    this.params ??= params;
    return (await this.ask(this.params)).result;
  };

  private async saveAsRead(
    params: SendParams,
    settingsHold: () => Promise<number>,
  ): Promise<Saved> {
    for (let tries = 1; ; tries += 1) {
      if (!this.params || tries > 1) this.decidedAt = await settingsHold();
      this.params ??= params;
      try {
        return await this.ask(this.params);
      } catch (error) {
        if (
          tries >= MAX_MOVED_SAVES ||
          this.evidence.mayStand ||
          refusalReason(error) !== 'chat_changed'
        )
          throw error;
      }
    }
  }

  private async ask(params: SendParams): Promise<Saved> {
    this.saved = await this.evidence.ask(() =>
      this.send(params, this.decidedAt),
    );
    this.outcome ??= this.saved.result.outcome;
    return this.saved;
  }

  get result(): Pick<SendResult, 'revision' | 'outcome'> | undefined {
    return (
      this.saved &&
      this.outcome && {
        revision: Math.max(this.saved.result.revision, this.parkedAt),
        outcome: this.outcome,
      }
    );
  }

  async recheck(): Promise<void> {
    if (this.params) await this.ask(this.params);
  }

  open<T>(
    run: () => Promise<T>,
    {
      beforeClaim,
      handedOver = (): void => undefined,
    }: Partial<Pick<HeldAnswer, 'beforeClaim' | 'handedOver'>> = {},
  ): Promise<T> {
    return sending.run(
      {
        message: this.message,
        intent: this.intent,
        save: this.save,
        beforeClaim: async (): Promise<void> => {
          await beforeClaim?.();
          this.evidence.claimingInMain();
        },
        handedOver,
      },
      run,
    );
  }
}

async function planModeMayBeOn(
  { message, intent }: AnswerPress,
  port: QuestionCommandOptions['port'],
): Promise<boolean> {
  if (!intent || intent.mode?.planMode === true) return false;
  const state = await readState(port, message).catch(() => undefined);
  const tab = state?.tabsFile.tabs.find(({ id }) => id === message.chatId);
  return tab === undefined || tab.planMode === true;
}

async function chatGotStricter(
  press: AnswerPress,
  port: QuestionCommandOptions['port'],
): Promise<boolean> {
  const { message, intent } = press;
  if (!intent) return false;
  const [{ boundingApprovalMode }, { chatTurnApprovalRevision }] =
    await Promise.all([
      import('../approvals/live-approval-modes'),
      import('../agent-runs/turn-approval-revision'),
    ]);
  const planMode = await planModeMayBeOn(press, port);
  const { mode, policyRevision } = intent.approval;
  return (
    planMode ||
    boundingApprovalMode(
      message.projectId,
      message.worktreeId,
      message.chatId,
      mode,
    ) !== mode ||
    chatTurnApprovalRevision(message) !== policyRevision
  );
}

async function sendOnDaemon(
  press: AnswerPress,
  caller: CanopyCallerDescriptor,
  port: QuestionCommandOptions['port'],
): Promise<Ending> {
  const [
    { routeChatSendToDaemon },
    { findPreparedBotTurnRoot },
    { resolveWorktreeCwd },
    { chatTurnApprovalRevision, chatTurnPolicyTierRevision },
    { resolveCommittedChatApprovalMode },
    { electronDaemonChatTurnStop },
    { assertDaemonRunsBotChat },
  ] = await Promise.all([
    import('./daemon-chat-send-launch'),
    import('../app-advisor/bot-turn-home'),
    import('../lib/resolve-worktree'),
    import('../agent-runs/turn-approval-revision'),
    import('../lib/chat-turn-approval-authority'),
    import('./core-chat-turn-adapter'),
    import('../lib/stored-send-settings'),
  ]);
  const { intent } = press;
  const withdrawal = { asked: false, done: false };
  const wait = stepsWithin(ANSWER_WAITS_MS.handoff);
  let launched: 'accepted' | 'parked' | undefined;
  const outcome = (error: unknown): unknown => {
    if (withdrawal.done || NEVER_STARTED.has(refusalReason(error)))
      return new AnswerNotSent(error);
    if (lostReply(error)) {
      if (press.saved) press.launchOpen = true;
      return error;
    }
    return press.launchOpen || withdrawal.asked ? outcomeUnknown() : error;
  };
  const message = intent ? withoutAnswerPayer(press.message) : press.message;
  const sent = await routeChatSendToDaemon(message, {
    caller: () => caller,
    send: press.save,
    ...(isBotProjectId(press.message.projectId) && {
      assertCanRun: assertDaemonRunsBotChat,
    }),
    findWorkerRoot: findPreparedBotTurnRoot,
    resolveCwd: resolveWorktreeCwd,
    approvalRevision: chatTurnApprovalRevision,
    policyTierRevision: chatTurnPolicyTierRevision,
    committedApprovalMode: (chat) =>
      resolveCommittedChatApprovalMode(chat, { askOnce: true }),
    stop: async (...stop): ReturnType<typeof electronDaemonChatTurnStop> => {
      withdrawal.asked = true;
      const answer = await electronDaemonChatTurnStop(...stop);
      withdrawal.done ||= answer.attemptStop === 'stopped';
      return answer;
    },
    answer: {
      outcome,
      handoffOpen: (): Promise<boolean> => {
        press.launchOpen = true;
        return wait();
      },
      claimIsTheWorkers: (): boolean => press.evidence.claimIsTheWorkers,
      launched: (how, queueRevision = 0): void => {
        launched = how;
        press.parkedAt = queueRevision;
      },
      ...(intent && {
        again: {
          intent,
          stricter: (): Promise<boolean> => chatGotStricter(press, port),
        },
      }),
    },
  });
  if (sent === undefined) throw canopyCapabilityUnavailableError();
  if (launched === undefined) return 'stopped';
  return launched === 'accepted' ? 'delivered' : 'queued';
}

type MainHostedPeer = ReturnType<
  typeof MainHostedPeerModule.createMainHostedPeer
>;

async function takeBack(
  owner: MainHostedPeer,
  press: AnswerPress,
): Promise<void> {
  const { message } = press;
  const turn = `chat-turn:${message.chatId}:${message.userMessageId}`;
  const twice = <T>(ask: () => Promise<T>): Promise<T> =>
    ask().catch((error: unknown) => {
      if (lostReply(error)) return ask();
      throw error;
    });
  try {
    const { turnRunId } = await twice(() =>
      owner.claim(message, {}, { idempotencyKey: `${turn}:main_hosted` }),
    );
    const end = {
      turnRunId,
      outcome: 'withdrawn' as const,
      promptNotHandedOver: true as const,
    };
    const { disposition } = await twice(() =>
      owner.settle(message, end, { idempotencyKey: `${turn}:settle` }),
    );
    if (disposition === 'ended') return;
  } catch (error) {
    if (lostReply(error)) throw outcomeUnknown();
  }
  try {
    await press.recheck();
  } catch (error) {
    if (refusalReason(error) === 'answer_retired') return;
    throw outcomeUnknown();
  }
  if (!press.saved?.withQueue) throw outcomeUnknown();
}

async function settleUnstarted(
  press: AnswerPress,
  openPeer: () => MainHostedPeer,
  error: unknown,
): Promise<void> {
  const { message } = press;
  if (!press.saved) throw withoutNote(error);
  if (press.saved.withQueue) return;
  const owner = openPeer();
  let claimed: boolean;
  try {
    await press.recheck();
    if (press.saved.withQueue) return;
    ({ alreadyAccepted: claimed } = await press.open(() =>
      owner.open(message, message, {
        idempotencyKey: `chat-send:${message.chatId}:${message.userMessageId}`,
      }),
    ));
  } catch (now) {
    if (refusalReason(now) === 'answer_retired')
      throw new AnswerNotSent(withoutNote(error));
    if (NEVER_STARTED.has(refusalReason(now))) throw new AnswerNotSent(error);
    throw outcomeUnknown();
  }
  if (claimed) throw outcomeUnknown();
  await takeBack(owner, press);
  if (press.saved.withQueue) return;
  throw new AnswerNotSent(withoutNote(error));
}

async function sendInMain(
  press: AnswerPress,
  port: QuestionCommandOptions['port'],
): Promise<Ending> {
  const { message } = press;
  const [
    { dispatchLocalWorktreeChatMessage },
    { runningMainHostedTurn, unsentMainHostedPrompt },
    { createMainHostedPeer, desktopPeer, hasMainHostedPeer },
  ] = await Promise.all([
    import('../services/chat-service'),
    import('./daemon-chat-provider-event-route'),
    import('./daemon-chat-main-hosted-peer'),
  ]);
  const again = press.intent !== undefined;
  if (!again && !hasMainHostedPeer()) throw canopyCapabilityUnavailableError();
  const ahead = runningMainHostedTurn(message, { includePending: true });
  if (!again && (await chatReserved(message))) return throwBusy();
  const connection = new AbortController();
  const openPeer = (): MainHostedPeer =>
    createMainHostedPeer(message, desktopPeer, connection.signal);
  try {
    let ranBefore = false;
    let handedOver = false;
    let error: unknown;
    try {
      if (again || ahead || !press.checked) {
        const { alreadyAccepted } = await press.open(() =>
          openPeer().open(message, message, {
            idempotencyKey: `chat-send:${message.chatId}:${message.userMessageId}`,
          }),
        );
        ranBefore = alreadyAccepted;
      }
      if (!ranBefore) {
        if (again || ahead) await reservationOver(message);
        if (again && (await chatGotStricter(press, port)))
          throw canopyCapabilityUnavailableError(GOT_STRICTER);
        if (!press.checked) throw canopyCapabilityUnavailableError(NOT_SENT);
        await press.open(() => dispatchLocalWorktreeChatMessage(message), {
          handedOver: (): void => {
            handedOver = true;
          },
          ...(again && {
            beforeClaim: async (): Promise<void> => {
              if (await planModeMayBeOn(press, port))
                throw canopyCapabilityUnavailableError(GOT_STRICTER);
            },
          }),
        });
        if (!press.saved) throw outcomeUnknown();
        error = unsentMainHostedPrompt(message);
      }
    } catch (failure) {
      error = failure;
    }
    if (handedOver) return 'delivered';
    if (ranBefore) throw outcomeUnknown();
    await settleUnstarted(press, openPeer, error);
    return 'queued';
  } finally {
    connection.abort();
  }
}

async function chatReserved(chat: Chat): Promise<boolean> {
  const { isMainHostedPromptSent, runningMainHostedTurn } =
    await import('./daemon-chat-provider-event-route');
  const turn = runningMainHostedTurn(chat, { includePending: true });
  return (
    !!turn && !turn.isClaimConfirmed && !isMainHostedPromptSent(turn.target)
  );
}

async function throwBusy(): Promise<never> {
  const { ChatTurnBusyError } = await import('../services/chat-queue-service');
  throw new ChatTurnBusyError();
}

async function reservationOver(chat: Chat): Promise<void> {
  const wait = stepsWithin(ANSWER_WAITS_MS.reservation);
  while (await chatReserved(chat)) if (!(await wait())) await throwBusy();
}

const expectedRevision = (request: ChatCommandRequest): number | undefined =>
  request.expectedTabRevision ?? request.expectedRevision;

const staleView = (
  request: QuestionCommandRequest,
  { revision, tabsFile }: ChatStateSnapshot,
): boolean => {
  const { chatId, questionId } = request.command;
  const expected = expectedRevision(request);
  return (
    expected !== undefined &&
    expected !== revision &&
    tabsFile.pendingQuestions?.some(
      (each) => each.requestId === questionId && each.chatId === chatId,
    ) === true
  );
};

async function answer(
  request: AnswerCommandRequest,
  state: ChatStateSnapshot,
  { port, caller }: QuestionCommandOptions,
): Promise<ChatCommandResult> {
  const { chatId, questionId } = request.command;
  const { commandId } = request;
  const messageId = `answer-${commandId}`;
  let mainHosted = false;
  const question = state.tabsFile.pendingQuestions?.find(
    (each) => each.requestId === questionId && each.chatId === chatId,
  );
  if (question && question.delivery !== 'async')
    throw canopyCapabilityUnavailableError();
  const evidence = new AnswerEvidence(
    commandKey(request),
    contentOf(request.command),
    question !== undefined && question.answeredAt === undefined,
  );
  const [
    { respondDaemonAsyncQuestion },
    { formatAskUserAnswers },
    { hasMainHostedPeer },
  ] = await Promise.all([
    import('./daemon-chat-question-route'),
    import('@canopy/execution-engine/lib/ask-user-answers'),
    import('./daemon-chat-main-hosted-peer'),
  ]);
  const done = (
    result?: Pick<SendResult, 'revision' | 'outcome'>,
  ): ChatCommandResult => ({
    commandId,
    revision: result?.revision ?? state.revision,
    outcome: result?.outcome ?? 'already_applied',
    entityId: chatId,
    messageId,
  });
  if (evidence.delivered) return done();
  let answers: AnswerCommand['answers'];
  const ask = async (
    params: SendParams,
    decidedAt: number | undefined,
  ): Promise<Saved> => {
    const { launchIntent } = params;
    const { workspaceId, worktreeId, revision, answerSend } =
      await respondDaemonAsyncQuestion(
        request,
        {
          chatId,
          questionId,
          answers: wireAnswers(answers),
          launchIntent,
          ...(mainHosted && { mainHosted: true as const }),
          ...(decidedAt !== undefined && { expectedRevision: decidedAt }),
        },
        commandId,
      );
    if (
      answerSend?.messageId !== messageId ||
      workspaceId !== request.projectId ||
      worktreeId !== request.worktreeId
    )
      throw outcomeUnknown();
    const { outcome, queued, leftQueue, launchReceipt } = answerSend;
    return {
      withQueue: queued || leftQueue === true,
      result: {
        commandId: params.commandId,
        revision,
        outcome,
        messageId,
        ...(launchReceipt ? { launchReceipt } : {}),
      },
    };
  };
  try {
    if (
      !question &&
      !evidence.remembered &&
      !(await cardAnswered(request, caller))
    )
      return { commandId, revision: state.revision, outcome: 'not_found' };
    answers = checkedAnswers(request.command.answers, question);
    const text = formatAskUserAnswers(answers);
    const mainHosts = hasMainHostedPeer();
    if (mainHosts) await reservationOver({ ...request, chatId });
    const { message, route } = await answerMessage(
      port,
      request,
      text,
      mainHosts,
    );
    mainHosted = route === 'main' && !isBotProjectId(request.projectId);
    const press = new AnswerPress(
      message,
      question !== undefined,
      evidence,
      ask,
      isBotProjectId(request.projectId)
        ? async (): Promise<number> => {
            const now = await answerMessage(port, request, text, mainHosts);
            if (stableStringify(now.message) !== stableStringify(message))
              throw canopyCapabilityUnavailableError(SETTINGS_MOVED);
            return now.revision;
          }
        : undefined,
    );
    for (let last = false; ; last = true) {
      try {
        const ending =
          route === 'daemon'
            ? await sendOnDaemon(press, caller, port)
            : await sendInMain(press, port);
        if (ending === 'delivered') evidence.noteDelivered();
        return done(press.result);
      } catch (error) {
        if (press.saved?.withQueue) return done(press.result);
        if (cardSettled(error))
          return await answerToSettledCard({ ...request, chatId }, text, port);
        const again =
          !(error instanceof AnswerNotSent) &&
          (evidence.unanswered || (lostReply(error) && route === 'daemon'));
        if (!last && again) {
          if (
            evidence.unanswered &&
            expectedRevision(request) !== undefined &&
            staleView(request, await readState(port, request))
          )
            throw error;
          continue;
        }
        if (
          route === 'daemon' &&
          press.saved &&
          !(error instanceof AnswerNotSent)
        ) {
          await press.recheck();
          if (press.saved.withQueue) return done(press.result);
        }
        throw error;
      }
    }
  } catch (error) {
    throw evidence.failure(error);
  }
}

async function answerToSettledCard(
  request: AnswerCommandRequest & { readonly chatId: string },
  text: string,
  port: QuestionCommandOptions['port'],
): Promise<ChatCommandResult> {
  const { commandId, projectId, worktreeId, chatId } = request;
  const [{ revision, queue }, { messages }] = await Promise.all([
    readState(port, request),
    port.getTranscriptPage({ projectId, worktreeId, chatId }),
  ]).catch(() => {
    throw outcomeUnknown();
  });
  if (
    messages.some(({ id }) => id === `answer-${commandId}`) ||
    queue.some(
      (chat) =>
        chat.chatId === chatId && chat.queue.some((row) => row.text === text),
    )
  )
    throw outcomeUnknown();
  return {
    commandId,
    revision,
    outcome: 'conflict',
    reason: 'The question is already settled.',
  };
}

async function cardAnswered(
  request: QuestionCommandRequest,
  caller: CanopyCallerDescriptor,
): Promise<boolean> {
  const { chatId, questionId } = request.command;
  const { readChatSnapshot } = await import('../lib/chat-snapshot-reader');
  const { answeredQuestions } = await readChatSnapshot(request, caller);
  return (
    answeredQuestions?.some(
      (card) => card.requestId === questionId && card.chatId === chatId,
    ) === true
  );
}

function dismissResult(
  { commandId, command }: QuestionCommandRequest,
  settled: { readonly revision: number; readonly dismissed: boolean },
  questionId = command.questionId,
): ChatCommandResult {
  return {
    commandId,
    revision: settled.revision,
    entityId: questionId,
    ...(settled.dismissed
      ? { outcome: 'already_applied' }
      : { outcome: 'conflict', reason: ALREADY_ANSWERED }),
  };
}

async function dismissOutcome(
  request: QuestionCommandRequest,
  questionId = request.command.questionId,
): Promise<ChatCommandResult | undefined> {
  const { settledDaemonQuestion } =
    await import('./daemon-chat-question-route');
  const { type, chatId } = request.command;
  const settled = await settledDaemonQuestion(request, {
    type,
    chatId,
    questionId,
  });
  return settled && dismissResult(request, settled, questionId);
}

async function dismiss(
  request: QuestionCommandRequest,
  state: ChatStateSnapshot,
): Promise<ChatCommandResult> {
  const { chatId, questionId } = request.command;
  const { commandId } = request;
  const question = state.tabsFile.pendingQuestions?.find(
    (each) => each.requestId === questionId && each.chatId === chatId,
  );
  if (!question)
    return (
      (await dismissOutcome(request)) ?? {
        commandId,
        revision: state.revision,
        outcome: 'not_found',
        entityId: questionId,
      }
    );
  if (question.delivery !== 'async') throw canopyCapabilityUnavailableError();
  const { respondDaemonAsyncQuestion } =
    await import('./daemon-chat-question-route');
  const send = (): ReturnType<typeof respondDaemonAsyncQuestion> =>
    respondDaemonAsyncQuestion(
      request,
      { chatId, questionId, dismissed: true },
      commandId,
    );
  const { isQuestionForOtherOwner, OTHER_QUESTION_OWNER_MESSAGE } =
    await import('../chat-questions/question-owner');
  if (isQuestionForOtherOwner(question))
    throw new Error(OTHER_QUESTION_OWNER_MESSAGE);
  try {
    const { revision, workspaceId, worktreeId } = await send().catch(
      (first: unknown) => {
        if (!lostReply(first)) throw first;
        return send().catch((second: unknown) => {
          throw cardSettled(second) ? second : first;
        });
      },
    );
    if (workspaceId !== request.projectId || worktreeId !== request.worktreeId)
      throw canopyCapabilityUnavailableError();
    return { commandId, revision, outcome: 'applied', entityId: questionId };
  } catch (error) {
    if (
      lostReply(error) ||
      cardSettled(error) ||
      (error instanceof CanopyOperationError &&
        refusalReason(error) === undefined &&
        (error.payload.kind === 'not_found' ||
          error.payload.code === 'core.chat.question.invalidState'))
    ) {
      const now = await dismissOutcome(request).catch(() => undefined);
      if (now) return now;
      if (cardSettled(error)) throw outcomeUnknown();
    }
    throw error;
  }
}

async function run(
  request: QuestionCommandRequest,
  options: QuestionCommandOptions,
): Promise<ChatCommandResult> {
  const { command } = request;
  const state = await readState(options.port, request);
  if (staleView(request, state)) {
    const own = records.get(commandKey(request));
    if (own && !own.saved) throw outcomeUnknown();
    if (!own)
      return {
        commandId: request.commandId,
        revision: state.revision,
        outcome: 'conflict',
        reason: `Expected revision ${expectedRevision(request)}, current revision is ${state.revision}`,
      };
  }
  try {
    return command.type === 'chat.answer_question'
      ? await answer({ ...request, command }, state, options)
      : await dismiss(request, state);
  } catch (error) {
    return refusedResult(error, request, state.revision);
  }
}

export interface QuestionCommandOptions {
  readonly port: Pick<ChatStateCommandPort, 'getState' | 'getTranscriptPage'>;
  readonly caller: CanopyCallerDescriptor;
}

export async function settleAsyncQuestionOnDaemon(
  request: QuestionCommandRequest,
  options: QuestionCommandOptions,
): Promise<ChatCommandResult> {
  const { canonicalDaemonChatScope } =
    await import('../lib/cowork-migration-map');
  const scoped = canonicalDaemonChatScope(request);
  const { settleHeldQuestionCommand } =
    await import('../chat-questions/held-answer');
  const answeredHere = await settleHeldQuestionCommand(scoped);
  if (answeredHere) return answeredHere;
  const key = commandKey(scoped);
  const content = contentOf(scoped.command);
  const underWay = running.get(key);
  const bound = underWay?.content ?? records.get(key)?.content;
  if (bound !== undefined && bound !== content)
    return {
      commandId: scoped.commandId,
      revision: 0,
      outcome: 'rejected',
      reason: 'This command id is already in use for another answer.',
    };
  if (underWay) return underWay.settled;
  const settled = run(scoped, options).finally(() => running.delete(key));
  running.set(key, { content, settled });
  return settled;
}

export {
  dismissOutcome,
  dismissResult,
  lostReply,
  NONE_SAVED,
  refusalReason,
  refusedResult,
  SETTINGS_MOVED,
  wireAnswers,
};
