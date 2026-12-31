import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  CORE_HOOK_QUEUE_CHAT_CONTROLS_REVISION as CHAT_CONTROLS,
  CORE_HOOK_QUEUE_HOOK_ACTION_REVISION as ACTIONS,
  CORE_HOOK_QUEUE_INSTRUCTION_DEFINITIONS,
  CORE_HOOK_QUEUE_PLAN_REVISION as PLAN,
  CORE_HOOK_QUEUE_QUERY_DEFINITIONS,
  CORE_HOOK_QUEUE_SCHEMA_REVISIONS,
  CORE_HOOK_QUEUE_STREAM_DEFINITIONS,
  CORE_HOOK_QUEUE_TERMINAL_REVISION as TERMINAL,
  CORE_INITIATED_WORK_HOOK_CHAT_KIND,
  CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND,
  CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND,
  CORE_INITIATED_WORK_RUN_KIND,
  OPERATION_LIMITS,
  isTerminalOperationStatus,
  type CanopyJsonValue,
  type CoreHookQueueChatPayload,
  type CoreHookQueueHostAnswer,
  type CoreHookQueueHostRequest,
  type CoreHookQueuePayload,
  type InitiatedWorkRunRecord,
  type OperationRecord,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import type { CanopyHandlerContext } from '../../runtime/types';
import type { HookShellVariables } from '../agent/host-requests/turn-shell-variables';
import { isAgentDaemonHostingRequired } from '../agent/hosting';
import {
  damagedCopiesOf,
  damagedCopyPath,
  pruneDamagedCopies,
} from '../damaged-copies';
import {
  OperationLedgerRefusedError,
  type OperationAcceptRequest,
  type OperationUnfinishedQuery,
} from '../operations/ledger';
import {
  OperationCancelRefusedError,
  OperationOwnerCancelUnavailableError,
  OperationRecoveryUnavailableError,
  type OperationService,
  type OperationServicePort,
} from '../operations/service';
import { HookChatClaims, type HookChatClaimRequest } from './hook-chat-claims';
import {
  HookQueue,
  type HookQueueEntryRef,
  type HookQueueHost,
} from './hook-queue';
import {
  HookQueueChatControls,
  type HookQueueChatEditSync,
} from './hook-queue-chat-controls';
import {
  HookQueuePayloadStore,
  type HookQueueKind,
  type HookQueueSavedEntry,
} from './hook-queue-store';
import { savedHookQueuePayload } from './hook-queue-portable';
import { reconcileQueuedHookChat } from './hook-queue-chat-reconcile';
import {
  createDaemonHookPipelines,
  type DaemonHookPipelineRunner,
} from './daemon-hook-pipelines';

export type {
  DaemonHookPipelineRunner,
  DaemonHookPipelineStart,
  DaemonHookPipelineWork,
} from './daemon-hook-pipelines';

const KINDS = {
  chat: CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND,
  pipeline: CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND,
} as const;
const UNREADABLE =
  "This queued hook work's saved details could not be read, so it was not run.";
const OUTBOX_LIMIT = 10_000;
const HOOK_VARIABLES_WAIT_MS = 10_000;

export interface DaemonHookQueueOptions {
  readonly dataRoot: string;
  readonly operations: Omit<OperationServicePort, 'ready'> &
    Pick<
      OperationService,
      | 'ready'
      | 'listUnfinished'
      | 'cancelQueuedPipeline'
      | 'recoverAgain'
      | 'recoverUnowned'
    >;
  readonly checkoutDir: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<string | null>;
  readonly onError?: (error: unknown, context: string) => void;
  readonly hookVariablesWaitMs?: number;
}

type Step =
  | 'resume'
  | 'reconcile'
  | 'cancel'
  | 'hookAction'
  | 'forceStart'
  | 'syncChatEdit'
  | 'hookVariables';
type Build = (generation: number, cancel?: true) => CoreHookQueueHostRequest;
interface Pending {
  readonly step: Step;
  readonly chatReservation?: string;
  readonly build: Build;
  readonly resolve: (answer: CoreHookQueueHostAnswer, ownerRun: string) => void;
  readonly reject?: (error: Error) => void;
  delivered: boolean;
  readonly terminal?: {
    readonly log?: (lines: readonly string[]) => Promise<void>;
    next: number;
    writes: Promise<unknown>;
  };
}
interface Question {
  readonly waiting: Pending;
  readonly answer: Promise<CoreHookQueueHostAnswer>;
  answeredBy?: string;
  readonly callers: Set<() => void>;
}
type QuestionStep = 'resume' | 'reconcile' | 'cancel';
const QUESTION_STEPS: readonly QuestionStep[] = [
  'resume',
  'reconcile',
  'cancel',
];
interface Owner {
  readonly run: string;
  readonly supersede: () => void;
  readonly clientInstanceId: string;
  readonly generation: number;
  readonly revision: number;
  readonly chatControls: boolean;
  readonly hookStarts: boolean;
  readonly hookVariables: boolean | 'all';
  readonly chatRecovery: boolean;
  readonly emit: (item: CoreHookQueueHostRequest) => boolean;
}

export type DaemonHookActionRequest = Omit<
  Extract<CoreHookQueueHostRequest, { step: 'hookAction' }>,
  'step' | 'requestId' | 'generation'
>;

export type DaemonHookRunStarted = Omit<
  Extract<CoreHookQueueHostRequest, { step: 'hookRunStarted' }>,
  'step'
>;

export interface DaemonHookStartsApp {
  attached(): boolean;
  servesHookStarts(): boolean;
  onAttached(listener: () => void): () => void;
  runStarted(run: DaemonHookRunStarted): () => void;
}

export interface DaemonHookShellVariables extends HookShellVariables {
  readonly all: boolean;
}

export interface DaemonHookManualRun {
  readonly operationId: string;
  finish(record: InitiatedWorkRunRecord | null): Promise<void>;
}

export interface DaemonHookHostActions {
  available(kind?: DaemonHookActionRequest['kind']): boolean;
  ask(
    request: DaemonHookActionRequest,
    signal: AbortSignal,
    onOutput?: (lines: readonly string[]) => Promise<void>,
  ): Promise<CoreHookQueueHostAnswer>;
  readonly openRun?: (
    run: Pick<OperationAcceptRequest, 'origin' | 'owner' | 'scope'>,
  ) => Promise<DaemonHookManualRun>;
}

const ANSWERS: Record<Step, readonly CoreHookQueueHostAnswer['status'][]> = {
  resume: ['queued', 'model_unavailable', 'invalidated'],
  reconcile: ['started', 'not_started', 'lost'],
  cancel: ['cancelled', 'cancel_refused'],
  hookAction: ['finished', 'invalidated', 'terminalOutput'],
  forceStart: ['forced', 'force_failed'],
  syncChatEdit: ['synced'],
  hookVariables: ['hookVariables', 'invalidated'],
};
const revisionFor = (kind: string): number =>
  kind === 'terminal' ? TERMINAL : ACTIONS;
const supportsChatControls = (current: Owner | null): current is Owner =>
  current !== null &&
  (current.revision >= CHAT_CONTROLS || current.chatControls);

function ownerUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.initiatedWork.hookQueue.ownerUnavailable',
    message: 'The desktop is not attached to the hook queue.',
    retry: { kind: 'same_request', delayMs: 1_000 },
  });
}

const hookVariablesUnanswered = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The desktop app didn't pass on your shell's settings, such as SSH_AUTH_SOCK, so this hook was not run.",
    retry: { kind: 'same_request' },
  });

const askedLater = (): OperationRecoveryUnavailableError =>
  new OperationRecoveryUnavailableError(
    'The desktop is not attached to the hook queue.',
  );

function refused(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.initiatedWork.hookQueue.refused',
    message,
    retry: { kind: 'never' },
  });
}

async function translated<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof OperationLedgerRefusedError)
      throw refused(error.message.slice(0, 1_024) || 'Refused.');
    if (error instanceof OperationOwnerCancelUnavailableError)
      throw ownerUnavailable();
    throw error;
  }
}

function claimRequest(params: HookChatClaimRequest): HookChatClaimRequest {
  return {
    runOperationId: params.runOperationId,
    chatId: params.chatId,
    userMessageId: params.userMessageId,
    scope: params.scope,
  };
}

async function writeFileAtomically(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function inner(payload: CoreHookQueuePayload): CanopyJsonValue {
  const value = payload.kind === 'chat' ? payload.chat : payload.pipeline;
  return JSON.parse(JSON.stringify(value)) as CanopyJsonValue;
}

export interface DaemonHookQueue {
  readonly module: RuntimeModule;
  readonly queue: HookQueue;
  readonly claims: HookChatClaims;
  readonly hostActions: DaemonHookHostActions;
  readonly hookStarts: DaemonHookStartsApp;
  readonly hookVariables: (
    scope: DaemonHookRunStarted['scope'],
    signal: AbortSignal,
  ) => Promise<DaemonHookShellVariables | undefined>;
  readonly servePipelines: (runner: DaemonHookPipelineRunner) => () => void;
  readonly pipelineWaitReason: (queueId: string) => string | undefined;
}

export function createDaemonHookQueue(
  options: DaemonHookQueueOptions,
): DaemonHookQueue {
  const onError = options.onError ?? ((): void => {});
  const operations = options.operations;
  const payloads = new HookQueuePayloadStore({
    directory: (): string =>
      join(options.dataRoot, 'initiated-work', 'hook-queue'),
    writeFileAtomically,
    quarantine: async (path): Promise<void> => {
      try {
        await rename(path, damagedCopyPath(path));
      } catch (error) {
        onError(error, 'hook-queue-quarantine');
        return;
      }
      await pruneDamagedCopies(damagedCopiesOf(path));
    },
  });
  const queue = new HookQueue({
    operations,
    payloads,
    cancelPipeline: (operationId, queueId): Promise<boolean> =>
      operations.cancelQueuedPipeline(operationId, queueId),
    onError,
  });
  const claims = new HookChatClaims({ operations });
  const daemonOwnsChats = isAgentDaemonHostingRequired();

  let owner: Owner | null = null;
  let lastRun: string | undefined;
  let generation = 0;
  let swept = false;
  const outbox: { build: Build; waiting?: Pending }[] = [];
  const pending = new Map<string, Pending>();
  const reserved = new Map<string, Build>();
  type ChatReservation = {
    build: Build;
    deliveredTo?: string;
    released?: boolean;
  };
  const chatReservations = new Map<string, ChatReservation>();
  const deliverReservation = (reservation: ChatReservation): void => {
    const current = owner;
    if (
      current?.chatRecovery &&
      reservation.deliveredTo !== current.run &&
      current.emit(reservation.build(current.generation))
    ) {
      reservation.deliveredTo = current.run;
      reservation.released = false;
    }
  };
  const unresumed = new Set<string>();
  const questions = new Map<string, Question>();
  const unknownCancels = new Set<string>();

  const canReceive = (waiting: Pending, current: Owner | null): boolean =>
    !waiting.chatReservation ||
    Boolean(
      current?.chatRecovery &&
      chatReservations.get(waiting.chatReservation)?.deliveredTo ===
        current.run,
    );
  const send = (build: Build, waiting?: Pending): void => {
    if (waiting && !canReceive(waiting, owner)) {
      if (waiting.delivered) return;
    } else if (owner && owner.emit(build(owner.generation))) {
      if (waiting) waiting.delivered = true;
      return;
    }
    if (outbox.length >= OUTBOX_LIMIT && !outbox[0]?.waiting) outbox.shift();
    outbox.push({ build, ...(waiting && { waiting }) });
  };
  const entry = (
    kind: HookQueueKind,
    ref: HookQueueEntryRef,
  ): {
    kind: HookQueueKind;
    operationId: string;
    queueId: string;
    operation: OperationRecord;
  } => ({
    kind,
    operationId: ref.operationId,
    queueId: ref.queueId,
    operation: ref.operation,
  });
  const attached = (): boolean => owner !== null;
  const needsRecovery = (kind: HookQueueKind, step: QuestionStep): boolean =>
    daemonOwnsChats && kind === 'chat' && step !== 'cancel';
  const canAsk = (kind: HookQueueKind, step: QuestionStep): boolean =>
    owner !== null && (!needsRecovery(kind, step) || owner.chatRecovery);
  const questionKey = (step: QuestionStep, operationId: string): string =>
    `${step}:${operationId}`;
  const raise = (
    step: QuestionStep,
    kind: HookQueueKind,
    ref: HookQueueEntryRef,
    saved?: HookQueueSavedEntry & { wire: CoreHookQueuePayload },
  ): Question => {
    const requestId = randomUUID();
    const base = { ...entry(kind, ref), requestId };
    const savedOf = saved && {
      runOperationId: saved.runOperationId,
      actionIndex: saved.actionIndex,
      revision: saved.revision,
      savedAt: saved.savedAt,
      payload: saved.wire,
    };
    const build: Build = (g) =>
      step === 'cancel' || !savedOf
        ? { ...base, step: 'cancel', generation: g }
        : { ...base, step, generation: g, saved: savedOf };
    let settle: (answer: CoreHookQueueHostAnswer) => void = () => {};
    const answer = new Promise<CoreHookQueueHostAnswer>((resolve) => {
      settle = resolve;
    });
    const waiting: Pending = {
      step,
      ...(needsRecovery(kind, step) && { chatReservation: ref.operationId }),
      build,
      resolve: (value, ownerRun) => {
        question.answeredBy = ownerRun;
        settle(value);
      },
      delivered: false,
    };
    const question: Question = {
      waiting,
      answer,
      callers: new Set(),
    };
    questions.set(questionKey(step, ref.operationId), question);
    pending.set(requestId, waiting);
    send(build, waiting);
    return question;
  };
  const lookupChatClaim = (
    runOperationId: string,
    chat: CoreHookQueueChatPayload,
  ): ReturnType<HookChatClaims['lookup']> =>
    claims.lookup({
      runOperationId,
      chatId: chat.chatId,
      userMessageId: chat.userMessageId,
      scope: { workspaceId: chat.projectId, worktreeId: chat.worktreeId },
    });
  const ask = async (
    step: QuestionStep,
    kind: HookQueueKind,
    ref: HookQueueEntryRef,
    saved?: HookQueueSavedEntry & { wire: CoreHookQueuePayload },
  ): Promise<CoreHookQueueHostAnswer> => {
    if (!canAsk(kind, step)) throw askedLater();
    const key = questionKey(step, ref.operationId);
    const question = questions.get(key) ?? raise(step, kind, ref, saved);
    if (!canAsk(kind, step)) throw askedLater();
    let leave = (): void => {};
    try {
      const answer = await new Promise<CoreHookQueueHostAnswer>(
        (resolve, reject) => {
          leave = (): void => reject(askedLater());
          question.callers.add(leave);
          void question.answer.then(resolve);
        },
      );
      if (
        step === 'reconcile' &&
        saved?.wire.kind === 'chat' &&
        answer.status === 'started'
      ) {
        const { chat } = saved.wire;
        const claim = await lookupChatClaim(saved.runOperationId, chat);
        if (
          claim?.state !== 'accepted' ||
          answer.outcome.kind !== 'chat' ||
          answer.outcome.chatId !== chat.chatId ||
          ref.operation.scope.chatId !== chat.chatId
        )
          throw new Error('The queued hook chat has no confirmed acceptance.');
      }
      if (questions.get(key) === question) questions.delete(key);
      if (
        step === 'reconcile' &&
        saved?.wire.kind === 'chat' &&
        answer.status === 'lost'
      ) {
        try {
          const claim = await lookupChatClaim(
            saved.runOperationId,
            saved.wire.chat,
          );
          if (claim?.state !== 'not_accepted' && claim?.state !== 'expired')
            throw new Error('The queued hook chat loss is unconfirmed.');
        } catch (error) {
          if (!(
            error instanceof OperationLedgerRefusedError &&
            error.refusal === 'key-reused'
          ))
            throw error;
        }
      }
      return answer;
    } finally {
      question.callers.delete(leave);
      if (
        question.answeredBy !== undefined &&
        question.answeredBy !== lastRun &&
        questions.get(key) === question
      )
        questions.delete(key);
    }
  };
  const sendReleased = (kind: HookQueueKind, ref: HookQueueEntryRef): void =>
    send(() => ({ ...entry(kind, ref), step: 'released' }));
  const retireReservation = (ref: HookQueueEntryRef): void => {
    reserved.delete(ref.operationId);
    if (unresumed.delete(ref.operationId))
      send(() => ({ ...entry(ref.kind, ref), step: 'release' }));
  };
  const forgetQuestions = (
    kind: HookQueueKind,
    ref: HookQueueEntryRef,
  ): void => {
    unknownCancels.delete(ref.operationId);
    for (const step of QUESTION_STEPS) {
      const key = questionKey(step, ref.operationId);
      const question = questions.get(key);
      if (!question) continue;
      const cancelledRead =
        kind === 'chat' &&
        step !== 'cancel' &&
        ref.operation.status === 'cancelled';
      if (cancelledRead) {
        for (const leave of question.callers) leave();
      } else if (question.callers.size > 0) continue;
      questions.delete(key);
      if (cancelledRead || !question.waiting.delivered) {
        const held = outbox.findIndex(
          (item) => item.waiting === question.waiting,
        );
        if (held >= 0) outbox.splice(held, 1);
        for (const [requestId, waiting] of pending)
          if (waiting === question.waiting) pending.delete(requestId);
      } else if (step === 'resume')
        void question.answer.then((answer) => {
          if (answer.status === 'queued') sendReleased(kind, ref);
        });
    }
  };
  const wire = (
    kind: HookQueueKind,
    saved: HookQueueSavedEntry,
    operation: OperationRecord,
  ): Promise<CoreHookQueuePayload | null> =>
    savedHookQueuePayload(kind, saved.payload, async () => {
      const { workspaceId, worktreeId } = operation.scope;
      return workspaceId && worktreeId
        ? options.checkoutDir(workspaceId, worktreeId)
        : null;
    });
  const hostFor = (kind: HookQueueKind): HookQueueHost => ({
    reserve(ref): void {
      const build: Build = () => ({ ...entry(kind, ref), step: 'reserve' });
      if (needsRecovery(kind, 'resume')) {
        const previous = chatReservations.get(ref.operationId);
        const reservation =
          previous && !previous.released ? previous : { build };
        reservation.build = build;
        chatReservations.set(ref.operationId, reservation);
        deliverReservation(reservation);
        return;
      }
      reserved.set(ref.operationId, build);
      if (unresumed.has(ref.operationId)) return;
      unresumed.add(ref.operationId);
      send(build);
    },
    release(ref): void {
      if (!needsRecovery(kind, 'resume')) return retireReservation(ref);
      chatReservations.delete(ref.operationId);
      send(() => ({ ...entry(kind, ref), step: 'release' }));
    },
    async resume(ref, saved, released) {
      const rejoining = questions.has(questionKey('resume', ref.operationId));
      const payload = rejoining
        ? undefined
        : await wire(kind, saved, ref.operation);
      if (payload === null)
        return { status: 'invalidated', message: UNREADABLE };
      const answer = await ask(
        'resume',
        kind,
        ref,
        payload && {
          ...saved,
          wire: payload,
        },
      );
      if (answer.status === 'queued') {
        unresumed.delete(ref.operationId);
        void released.then(() => sendReleased(kind, ref));
        return { status: 'queued' };
      }
      if (answer.status === 'invalidated')
        return { status: 'invalidated', message: answer.message };
      return { status: 'model_unavailable' };
    },
    async reconcile(ref, saved) {
      if (questions.has(questionKey('resume', ref.operationId)))
        return { status: 'not_started' };
      const payload = await wire(kind, saved, ref.operation);
      if (!payload) return { status: 'lost' };
      if (payload.kind === 'chat' && !daemonOwnsChats)
        return reconcileQueuedHookChat(claims, payload.chat);
      const answer = await ask('reconcile', kind, ref, {
        ...saved,
        wire: payload,
      });
      if (answer.status === 'started')
        return { status: 'started', outcome: answer.outcome };
      return answer.status === 'not_started'
        ? { status: 'not_started' }
        : { status: 'lost' };
    },
    async cancel(ref) {
      if (!owner && ref.operation.status === 'queued') return;
      if (!owner && !unknownCancels.has(ref.operationId))
        throw new OperationCancelRefusedError(
          'Nothing running here can cancel this queued hook work yet.',
        );
      let answer: CoreHookQueueHostAnswer;
      try {
        answer = await ask('cancel', kind, ref);
      } catch (error) {
        if (!(error instanceof OperationRecoveryUnavailableError)) throw error;
        unknownCancels.add(ref.operationId);
        if (attached()) settleCancels();
        throw new OperationOwnerCancelUnavailableError(
          'The desktop left before it answered, so this queued hook work may or may not be cancelled.',
        );
      }
      if (answer.status === 'cancel_refused')
        throw new OperationCancelRefusedError(answer.message);
    },
    cancelled(ref): void {
      send(() => ({ ...entry(kind, ref), step: 'cancelled' }));
    },
    attached: () => canAsk(kind, 'resume'),
  });
  const settleCancels = (): void => {
    for (const operationId of Array.from(unknownCancels)) {
      unknownCancels.delete(operationId);
      void (async (): Promise<void> => {
        const operation = await operations.get(operationId);
        const intent = operation?.cancellation;
        if (
          !operation ||
          !intent ||
          isTerminalOperationStatus(operation.status)
        )
          return;
        const cancelled = await operations.cancel(operationId, {
          reason: intent.reason,
          requestedBy: intent.requestedBy,
        });
        const queueId = operation.receipt.idempotencyKey;
        if (cancelled.operation.status === 'cancelled' && queueId)
          await payloads.remove(queueId);
      })().catch((error: unknown) => {
        if (
          !(error instanceof OperationLedgerRefusedError) &&
          !(error instanceof OperationOwnerCancelUnavailableError)
        )
          onError(error, 'hook-queue-cancel');
      });
    }
  };
  queue.registerHost('chat', hostFor('chat'));
  const pipelines = createDaemonHookPipelines({
    app: hostFor('pipeline'),
    appAttached: attached,
    appAsked: (operationId) =>
      questions.has(questionKey('resume', operationId)),
    operations,
    queue,
    portable: (saved, operation) => wire('pipeline', saved, operation),
    onError,
  });
  queue.registerHost('pipeline', pipelines.host);
  operations.subscribe(({ operation }) => {
    if (operation.status === 'queued') {
      const reservation = chatReservations.get(operation.operationId);
      if (reservation) reservation.released = true;
    }
    if (!isTerminalOperationStatus(operation.status)) return;
    const kind =
      operation.kind === KINDS.chat
        ? 'chat'
        : operation.kind === KINDS.pipeline
          ? 'pipeline'
          : null;
    const queueId = operation.receipt.idempotencyKey;
    if (!kind || !queueId) return;
    const { operationId } = operation;
    const ref: HookQueueEntryRef = { kind, operationId, queueId, operation };
    chatReservations.delete(operationId);
    retireReservation(ref);
    forgetQuestions(kind, ref);
  });

  const recoverPausedEntries = async (current: Owner): Promise<boolean> => {
    const ledger = await operations.ready();
    const persistedOwner = ledger.ownerRun;
    if (persistedOwner !== null && ledger.runEpoch !== persistedOwner)
      return false;
    let after: OperationUnfinishedQuery['after'];
    do {
      const page = await operations.listUnfinished({
        kinds: [KINDS.chat, KINDS.pipeline],
        limit: OPERATION_LIMITS.listPageMax,
        after,
      });
      for (const operation of page.items) {
        if (owner !== current) return false;
        if (
          operation.status === 'paused' &&
          operation.restart?.disposition === 'awaiting-resume' &&
          (operation.kind === KINDS.pipeline || !operation.cancellation) &&
          !reserved.has(operation.operationId) &&
          !chatReservations.has(operation.operationId)
        ) {
          await operations.recoverAgain(operation.operationId);
          if (!operation.cancellation) continue;
          unknownCancels.add(operation.operationId);
          settleCancels();
        }
      }
      after = page.next ?? undefined;
    } while (after !== undefined);
    return true;
  };

  let scanned = false;
  let scanning = false;
  let scanRetry: ReturnType<typeof setTimeout> | undefined;
  const scan = (delay = 1_000): void => {
    const current = owner;
    if (!current || scanned || scanning) return;
    scanning = true;
    void recoverPausedEntries(current)
      .then((complete) => {
        scanned = complete;
      })
      .catch((error: unknown) => onError(error, 'hook-queue-recover'))
      .finally(() => {
        scanning = false;
        if (scanned || !owner) return;
        if (owner !== current) return scan();
        scanRetry = setTimeout(() => scan(Math.min(delay * 2, 30_000)), delay);
        scanRetry.unref();
      });
  };

  const currentOwner = (context: CanopyHandlerContext): Owner => {
    if (owner?.clientInstanceId === context.caller.clientInstanceId)
      return owner;
    throw ownerUnavailable();
  };
  const failHookActions = (): void => {
    for (const [requestId, waiting] of pending)
      if (waiting.reject) {
        if (waiting.terminal)
          owner?.emit(waiting.build(owner.generation, true));
        pending.delete(requestId);
        waiting.reject(ownerUnavailable());
      }
  };
  const endWaits = (): void => {
    for (const question of questions.values())
      for (const leave of Array.from(question.callers)) leave();
  };
  const dropUnusedAnswers = (): void => {
    for (const [key, question] of questions)
      if (question.answeredBy !== undefined && question.callers.size === 0)
        questions.delete(key);
  };
  const hostActions: DaemonHookHostActions = {
    available: (kind = 'chat') => (owner?.revision ?? 0) >= revisionFor(kind),
    ask: (request, signal, onOutput) =>
      new Promise((resolve, reject) => {
        const current = owner;
        if (!current || current.revision < revisionFor(request.kind))
          return reject(ownerUnavailable());
        const requestId = randomUUID();
        const { action, actionDigest, definitionSource, ...asked } = request;
        const planned =
          current.revision >= PLAN ? { action, actionDigest } : {};
        const build: Build = (g, cancel) => ({
          ...asked,
          ...planned,
          ...(current.revision >= PLAN &&
            current.chatRecovery &&
            definitionSource && { definitionSource }),
          step: 'hookAction',
          requestId,
          generation: g,
          ...(cancel && { cancel }),
        });
        const settle = (): void => {
          pending.delete(requestId);
          signal.removeEventListener('abort', onAbort);
        };
        const onAbort = (): void => {
          if (waiting.terminal) {
            if (!current.emit(build(current.generation, true)))
              waiting.reject?.(ownerUnavailable());
            return;
          }
          settle();
          reject(new Error('Hook run cancelled.'));
        };
        const waiting: Pending = {
          step: 'hookAction',
          build,
          resolve: (answer) => {
            settle();
            resolve(answer);
          },
          reject: (error) => {
            settle();
            void (waiting.terminal?.writes ?? Promise.resolve()).then(() =>
              reject(error),
            );
          },
          delivered: true,
          ...(request.kind === 'terminal' && {
            terminal: { log: onOutput, next: 0, writes: Promise.resolve() },
          }),
        };
        if (signal.aborted) return reject(new Error('Hook run cancelled.'));
        signal.addEventListener('abort', onAbort, { once: true });
        pending.set(requestId, waiting);
        if (!current.emit(build(current.generation)))
          waiting.reject?.(ownerUnavailable());
      }),
    openRun: async (run) => {
      const { operationId } = (
        await operations.admit({
          kind: CORE_INITIATED_WORK_RUN_KIND,
          status: 'running',
          ...run,
        })
      ).operation;
      return {
        operationId,
        finish: async (record): Promise<void> => {
          if (record)
            await operations.finish(operationId, {
              status: 'completed',
              outcome: record,
            });
          else await operations.finishCancelled(operationId);
        },
      };
    },
  };
  const startedHookRuns = new Map<string, DaemonHookRunStarted>();
  const attachListeners = new Set<() => void>();
  const sendHookRunStarted = (run: DaemonHookRunStarted): void => {
    if (owner?.hookStarts) owner.emit({ ...run, step: 'hookRunStarted' });
  };
  const hookStarts: DaemonHookStartsApp = {
    attached,
    servesHookStarts: () => owner?.hookStarts === true,
    onAttached: (listener) => {
      attachListeners.add(listener);
      return (): void => void attachListeners.delete(listener);
    },
    runStarted: (run) => {
      startedHookRuns.set(run.runId, run);
      sendHookRunStarted(run);
      return (): void => void startedHookRuns.delete(run.runId);
    },
  };
  const hookVariablesWaitMs =
    options.hookVariablesWaitMs ?? HOOK_VARIABLES_WAIT_MS;
  const untilAttached = (signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        attachListeners.delete(done);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, hookVariablesWaitMs);
      attachListeners.add(done);
      signal.addEventListener('abort', done, { once: true });
      if (signal.aborted) done();
    });
  const hookVariables: DaemonHookQueue['hookVariables'] = async (
    scope,
    signal,
  ) => {
    if (!attached()) await untilAttached(signal);
    signal.throwIfAborted();
    const current = owner;
    if (!current?.hookVariables) return undefined;
    return new Promise((resolve, reject) => {
      const requestId = randomUUID();
      const settle = (): void => {
        clearTimeout(timer);
        pending.delete(requestId);
        signal.removeEventListener('abort', fail);
      };
      const fail = (): void => {
        settle();
        reject(hookVariablesUnanswered());
      };
      const timer = setTimeout(fail, hookVariablesWaitMs);
      const waiting: Pending = {
        step: 'hookVariables',
        build: (g) => ({
          step: 'hookVariables',
          requestId,
          generation: g,
          scope,
        }),
        resolve: (answer) => {
          if (answer.status !== 'hookVariables') return fail();
          settle();
          resolve({
            all: current.hookVariables === 'all',
            variables: answer.variables,
            leftOut: answer.leftOut ?? [],
          });
        },
        reject: fail,
        delivered: true,
      };
      signal.addEventListener('abort', fail, { once: true });
      pending.set(requestId, waiting);
      if (!current.emit(waiting.build(current.generation))) fail();
    });
  };
  const askForceStart = (
    ref: HookQueueEntryRef,
    signal?: AbortSignal,
  ): Promise<{ forced: boolean }> =>
    new Promise((resolve, reject) => {
      const current = owner;
      if (!supportsChatControls(current)) return reject(ownerUnavailable());
      if (signal?.aborted)
        return reject(new Error('Forced hook chat start was cancelled.'));
      const requestId = randomUUID();
      const build: Build = (g) => ({
        ...entry('chat', ref),
        step: 'forceStart',
        requestId,
        generation: g,
      });
      const settle = (): void => {
        pending.delete(requestId);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        settle();
        reject(new Error('Forced hook chat start was cancelled.'));
      };
      const waiting: Pending = {
        step: 'forceStart',
        build,
        resolve: (answer) => {
          settle();
          if (answer.status === 'forced') {
            resolve({ forced: answer.forced });
            return;
          }
          if (answer.status === 'force_failed') {
            reject(
              new CanopyOperationError({
                kind: 'internal',
                message: answer.message,
                retry: { kind: 'never' },
              }),
            );
            return;
          }
          reject(
            new CanopyOperationError({
              kind: 'internal',
              message: 'Unexpected answer to forced hook chat start.',
              retry: { kind: 'never' },
            }),
          );
        },
        reject: (error) => {
          settle();
          reject(error);
        },
        delivered: true,
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      pending.set(requestId, waiting);
      if (!current.emit(build(current.generation)))
        waiting.reject?.(ownerUnavailable());
    });

  const askSyncChatEdit = (
    ref: HookQueueEntryRef,
    update: HookQueueChatEditSync,
  ): Promise<{ applied: boolean }> =>
    new Promise((resolve) => {
      const current = owner;
      if (!supportsChatControls(current)) return resolve({ applied: false });
      const requestId = randomUUID();
      const build: Build = (g) => ({
        ...entry('chat', ref),
        step: 'syncChatEdit',
        requestId,
        generation: g,
        revision: update.revision,
        ...(update.interfaceMode !== undefined
          ? { interfaceMode: update.interfaceMode }
          : {}),
      });
      const finish = (applied: boolean): void => {
        pending.delete(requestId);
        resolve({ applied });
      };
      const waiting: Pending = {
        step: 'syncChatEdit',
        build,
        resolve: (answer) =>
          finish(answer.status === 'synced' ? answer.applied : false),
        reject: () => finish(false),
        delivered: true,
      };
      pending.set(requestId, waiting);
      if (!current.emit(build(current.generation))) finish(false);
    });

  const chatControls = new HookQueueChatControls({
    operations,
    payloads,
    queue,
    checkoutDir: options.checkoutDir,
    host: {
      forceStart: askForceStart,
      syncChatEdit: askSyncChatEdit,
    },
  });

  const queueOperation = async (
    kind: HookQueueKind,
    operationId: string,
    queueId: string,
  ): Promise<OperationRecord> => {
    const operation = await operations.get(operationId);
    if (
      operation?.kind !== KINDS[kind] ||
      operation.receipt.idempotencyKey !== queueId
    )
      throw refused('This queued hook work is not recorded.');
    return operation;
  };
  const confirmPriorStart = async (
    operation: OperationRecord,
    queueId: string,
    chatId: string,
  ): Promise<void> => {
    const unconfirmed = (): CanopyOperationError =>
      refused('The queued hook chat has no confirmed acceptance.');
    const read = await payloads.read(queueId);
    if (
      read.status !== 'ok' ||
      read.entry.kind !== 'chat' ||
      operation.scope.chatId !== chatId
    )
      throw unconfirmed();
    const { runOperationId, actionIndex } = read.entry;
    const receipt = await queue.lookup(
      'chat',
      queueId,
      runOperationId,
      actionIndex,
    );
    const payload = await wire('chat', read.entry, operation);
    if (
      receipt.status !== 'waiting' ||
      receipt.operationId !== operation.operationId ||
      payload?.kind !== 'chat' ||
      payload.chat.chatId !== chatId ||
      (await lookupChatClaim(runOperationId, payload.chat))?.state !==
        'accepted'
    )
      throw unconfirmed();
  };
  const module = defineRuntimeModule({
    name: 'core.initiatedWork.hookQueue',
    plane: 'core',
    definitions: {
      queries: CORE_HOOK_QUEUE_QUERY_DEFINITIONS,
      instructions: CORE_HOOK_QUEUE_INSTRUCTION_DEFINITIONS,
      streams: CORE_HOOK_QUEUE_STREAM_DEFINITIONS,
    },
    schemaRevisions: CORE_HOOK_QUEUE_SCHEMA_REVISIONS,
    handlers: {
      queries: {
        'core.initiatedWork.chatClaim.lookup': (params, context) =>
          translated(async () => {
            currentOwner(context);
            return { claim: await claims.lookup(claimRequest(params)) };
          }),
        'core.initiatedWork.queue.lookup': (params, context) =>
          translated(async () => {
            currentOwner(context);
            return {
              lookup: await queue.lookup(
                params.kind,
                params.queueId,
                params.runOperationId,
                params.actionIndex,
              ),
            };
          }),
      },
      instructions: {
        'core.initiatedWork.chatClaim.claim': (params, context) =>
          translated(async () => {
            currentOwner(context);
            return { claim: await claims.claim(claimRequest(params)) };
          }),
        'core.initiatedWork.chatClaim.finish': (params, context) =>
          translated(async () => {
            currentOwner(context);
            const claim = await operations.get(params.claimOperationId);
            if (
              claim?.kind !== CORE_INITIATED_WORK_HOOK_CHAT_KIND ||
              claim.scope.chatId !== params.chatId
            )
              throw refused('This hook chat claim is not recorded.');
            const { result } = params;
            if (result.kind === 'failed')
              await claims.recordFailed(
                params.claimOperationId,
                result.message,
              );
            else {
              const ids = {
                chatId: params.chatId,
                userMessageId: result.userMessageId,
              };
              if (result.kind === 'accepted')
                await claims.recordAccepted(params.claimOperationId, ids);
              else
                await claims.recordNotAccepted(
                  params.claimOperationId,
                  ids,
                  result.reason,
                );
            }
            return { status: 'recorded' as const };
          }),
        'core.initiatedWork.queue.enqueue': (params, context) =>
          translated(async () => {
            currentOwner(context);
            const payload =
              params.payload.kind === 'chat'
                ? params.payload.chat
                : params.payload.pipeline;
            if (
              params.payload.kind !== params.kind ||
              payload.identity.operationId !== params.runOperationId ||
              payload.identity.actionIndex !== params.actionIndex ||
              payload.projectId !== params.scope.workspaceId ||
              payload.worktreeId !== params.scope.worktreeId
            )
              throw refused('The queued details do not match this entry.');
            const admission = await queue.enqueue({
              chatBinding: params.chatBinding,
              kind: params.kind,
              queueId: params.queueId,
              runOperationId: params.runOperationId,
              actionIndex: params.actionIndex,
              scope:
                params.payload.kind === 'chat'
                  ? { ...params.scope, chatId: params.payload.chat.chatId }
                  : params.scope,
              payload: inner(params.payload),
            });
            return { admission };
          }),
        'core.initiatedWork.queue.edit': (params, context) =>
          translated(async () => {
            currentOwner(context);
            return queue.runSerialized(params.queueId, async () => {
              const found = await queue.lookup(
                'chat',
                params.queueId,
                params.runOperationId,
                params.actionIndex,
              );
              const read = await payloads.read(params.queueId);
              if (
                found.status !== 'waiting' ||
                read.status !== 'ok' ||
                read.entry.kind !== 'chat' ||
                params.revision < read.entry.revision ||
                params.payload.identity.operationId !== params.runOperationId
              )
                throw refused('This queued hook chat can no longer be edited.');
              await queue.saveEdit(
                {
                  ...read.entry,
                  revision: params.revision,
                  savedAt: new Date().toISOString(),
                  payload: inner({ kind: 'chat', chat: params.payload }),
                },
                {
                  limitToSavedApprovalMode: params.limitToSavedApprovalMode,
                  current: read.entry,
                },
              );
              return { status: 'saved' as const };
            });
          }),
        'core.initiatedWork.queue.chat.cancel': (params, context) =>
          translated(async () => {
            currentOwner(context);
            return chatControls.cancel(
              params.queueId,
              context.caller.principalId,
            );
          }),
        'core.initiatedWork.queue.chat.force': (params, context) =>
          translated(async () => {
            currentOwner(context);
            return chatControls.force(params.queueId, context.signal);
          }),
        'core.initiatedWork.queue.chat.setInterfaceMode': (params, context) =>
          translated(async () => {
            currentOwner(context);
            return chatControls.setInterfaceMode({
              workspaceId: params.workspaceId,
              worktreeId: params.worktreeId,
              chatId: params.chatId,
              interfaceMode: params.interfaceMode,
            });
          }),
        'core.initiatedWork.queue.markStarting': (params, context) =>
          translated(async () => {
            currentOwner(context);
            const operation = await queueOperation(
              params.kind,
              params.operationId,
              params.queueId,
            );
            if (params.forceRequestId !== undefined) {
              const current = currentOwner(context);
              if (
                params.kind !== 'chat' ||
                operation.status !== 'queued' ||
                operation.cancellation
              )
                throw refused('This hook chat is no longer waiting for Force.');
              const request = pending
                .get(params.forceRequestId)
                ?.build(current.generation);
              if (!request) return { status: 'forceExpired' as const };
              if (
                request.step !== 'forceStart' ||
                request.operationId !== params.operationId ||
                request.queueId !== params.queueId
              )
                throw refused(
                  'This Force request does not match the queued chat.',
                );
            }
            return { status: await queue.markStarting(params.operationId) };
          }),
        'core.initiatedWork.queue.finish': (params, context) =>
          translated(async () => {
            const current = currentOwner(context);
            const { kind, operationId, queueId, result } = params;
            const operation = await queueOperation(kind, operationId, queueId);
            if (result.kind === 'started') {
              if (
                daemonOwnsChats &&
                kind === 'chat' &&
                result.outcome.kind === 'chat' &&
                result.outcome.result === 'already_started'
              ) {
                await confirmPriorStart(
                  operation,
                  queueId,
                  result.outcome.chatId,
                );
                if (owner !== current) throw ownerUnavailable();
              }
              await queue.finishStarted(operationId, queueId, result.outcome);
            } else if (result.kind === 'cancelled')
              await queue.finishCancelled(operationId, queueId);
            else
              await queue.finishFailed(
                operationId,
                queueId,
                'core.initiatedWork.hookQueue.startFailed',
                result.message,
              );
            return { status: 'finished' as const };
          }),
        'core.initiatedWork.queue.resume': async (params, context) => {
          const current = currentOwner(context);
          const waiting = pending.get(params.requestId);
          if (
            !waiting ||
            current.generation !== params.generation ||
            !canReceive(waiting, current)
          )
            return { status: 'stale' as const };
          const { answer } = params;
          const terminal = waiting.terminal;
          if (
            !ANSWERS[waiting.step].includes(answer.status) ||
            (answer.status === 'terminalOutput'
              ? !terminal || answer.sequence > terminal.next
              : !terminal &&
                answer.status === 'finished' &&
                answer.result.output !== undefined)
          )
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              message: `A ${waiting.step} step cannot be answered ${answer.status} here.`,
              retry: { kind: 'never' },
            });
          const live = (): boolean =>
            owner === current &&
            current.generation === params.generation &&
            pending.get(params.requestId) === waiting;
          if (terminal && answer.status === 'terminalOutput') {
            if (answer.sequence === terminal.next && ++terminal.next)
              terminal.writes = terminal.writes
                .then(() => (live() ? terminal.log?.(answer.lines) : undefined))
                .catch((error: unknown) => {
                  if (live())
                    current.emit(waiting.build(current.generation, true));
                  waiting.reject?.(error as Error);
                });
            await terminal.writes;
            return { status: live() ? 'ack' : 'stale' } as const;
          }
          await terminal?.writes;
          if (!live()) return { status: 'stale' as const };
          pending.delete(params.requestId);
          waiting.resolve(answer, current.run);
          return { status: 'ack' as const };
        },
      },
      streams: {
        'core.initiatedWork.queue.hostRequests': (
          params,
          context,
          sink,
        ): Promise<() => void> => {
          const takeover = lastRun !== undefined && lastRun !== params.ownerRun;
          lastRun = params.ownerRun;
          let open = true;
          const me: Owner = {
            run: params.ownerRun,
            supersede: () => {
              if (!open) return;
              open = false;
              sink.end('completed');
            },
            clientInstanceId: context.caller.clientInstanceId,
            generation: ++generation,
            revision: params.revision ?? 0,
            chatControls: params.chatControls === true,
            hookStarts: params.hookStarts === true,
            hookVariables: params.hookVariables ?? false,
            chatRecovery: params.chatRecovery === 'definitionSource',
            emit: (item) => open && sink.emit(item) !== null,
          };
          failHookActions();
          const previous = owner;
          owner = me;
          previous?.supersede();
          if (!me.chatRecovery)
            for (const question of questions.values())
              if (question.waiting.chatReservation)
                for (const leave of question.callers) leave();
          if (takeover) {
            dropUnusedAnswers();
            for (const [operationId, build] of reserved) {
              unresumed.add(operationId);
              send(build);
            }
          }
          for (const reservation of chatReservations.values())
            deliverReservation(reservation);
          for (const waiting of pending.values())
            if (waiting.delivered && !waiting.reject)
              send(waiting.build, waiting);
          for (const held of outbox.splice(0)) send(held.build, held.waiting);
          for (const run of startedHookRuns.values()) sendHookRunStarted(run);
          for (const listener of Array.from(attachListeners)) listener();
          queue.recoverWaiting();
          settleCancels();
          clearTimeout(scanRetry);
          scan();
          if (!swept) {
            swept = true;
            void operations
              .ready()
              .then(() => queue.sweep())
              .catch((error: unknown) => onError(error, 'hook-queue-sweep'));
          }
          const detach = (): void => {
            open = false;
            if (owner !== me) return;
            owner = null;
            clearTimeout(scanRetry);
            failHookActions();
            endWaits();
            pipelines.appLeft();
          };
          context.signal.addEventListener(
            'abort',
            () => {
              detach();
              sink.end('cancelled');
            },
            { once: true },
          );
          return Promise.resolve(detach);
        },
      },
    },
  });
  return {
    module,
    queue,
    claims,
    hostActions,
    hookStarts,
    hookVariables,
    servePipelines: pipelines.serve,
    pipelineWaitReason: pipelines.waitReason,
  };
}
