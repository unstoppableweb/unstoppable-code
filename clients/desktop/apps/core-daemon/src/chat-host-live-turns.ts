import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyDispatcherInstructionHandlerMap,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { isInputLedger } from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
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
  CORE_CHAT_TURN_RESUME_INSTRUCTION_DEFINITIONS,
  type CanopyInstructionResult,
  type CoreChatTurnResumeParams,
} from '@canopy/protocol/canopy-core';
import {
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  assertDerivedChatStorageConfined,
  isStoredQuestionList,
  translateChatReadError,
} from './chat-host-reads';
import type { DaemonChatSearchEngine } from './chat-host-search';

/**
 * The daemon chat host's live-turn instructions (CAN-9199 B2-A):
 * `core.chat.question.respond`, `core.chat.inputDelivery.action` and
 * `core.chat.turn.resume`.
 *
 * Each runs every check Electron main runs before it changes anything, then
 * acts only through a live-turn port the agent host lane (CAN-9909 8-C)
 * composes. This build composes none, so each fails closed:
 *
 * - A question is found in the chat's scopes; a secret request is refused
 *   (CAN-9055: only its own form settles it), a settled one is answered
 *   `invalidState`, and a synchronous answer no provider waits for is
 *   `invalidState` too (D7: never commit an answer no provider hears). Any
 *   settlement that would commit needs `DaemonChatQuestionWaits.settle`;
 *   without it the call refuses `capability_unavailable` with
 *   `details.reason: 'execution_uncomposed'`, before any write.
 * - A delivery row is found by id and revision (a gone or changed row is
 *   `conflict`, as the desktop coordinator answers), then the action needs
 *   the delivery coordinator, which composes with live execution: refused
 *   `execution_uncomposed` before any write.
 * - A resume takes only an offer this process made after its own Stop.
 *   Offers never survive a restart, so a fresh daemon answers `stale`; a
 *   taken offer launches through `DaemonChatTurnResumeLauncher`, which by
 *   default refuses, so the offer is kept and the answer is `failed`,
 *   retryable.
 *
 * Every call needs `chat_storage_v2` and `chat_storage_manifests` to admit
 * the daemon before any I/O; workflow scopes are refused `permission_denied`.
 */

/** The instructions this module registers, sorted. */
export const DAEMON_CHAT_LIVE_TURN_OPERATIONS = [
  'core.chat.inputDelivery.action',
  'core.chat.question.respond',
  'core.chat.turn.resume',
] as const;

export const DAEMON_CHAT_LIVE_TURN_MODULE = 'core.daemon.chat-live-turns';

/** How many scopes a question lookup reads, as the turn cancel lookup. */
const QUESTION_LOOKUP_LIMIT = 20;

const CHAT_NAMESPACES = ['chat_storage_v2', 'chat_storage_manifests'] as const;

const QUESTION_ANSWER_SHAPE_MESSAGE =
  'Send answers keyed by question ID, or dismissed: true.';
const SECRET_REQUEST_MESSAGE =
  'Answer this secret request in its form on this computer.';
// Main's REMOTE_QUESTION_ANSWER_REFUSAL (CAN-7865), word for word.
const PERSON_HERE_MESSAGE =
  'This question needs someone at the computer running the chat.';
const STALE_ROW =
  'The message changed. Review its current status before trying again.';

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

/**
 * The question waits of daemon-hosted turns (CAN-9909 8-C binds `session.ui`).
 * `isOpen` says whether a provider still waits on a synchronous question;
 * `settle` commits an answer or dismissal and wakes the wait. Until 8-C binds
 * it or L2-Q1 binds a host's own runs, nothing is open or settles.
 */
export interface DaemonChatQuestionWaits {
  isOpen(questionId: string): boolean;
  /** A live wait's scope, read before the (maybe cold) chat index (L2-Q1). */
  liveScope?(
    questionId: string,
  ): { readonly scope: ScopeKey; readonly chatId: string } | undefined;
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
  }) => Promise<QuestionResult>;
}

/** No daemon-hosted turn waits on a question in this build. */
export const NO_DAEMON_CHAT_QUESTION_WAITS: DaemonChatQuestionWaits = {
  isOpen: () => false,
};

/**
 * Starts a resumed turn on the chat's stored settings (CAN-9909 8-C turn
 * launch). Resolves true once the turn is handed to the runner, false when
 * the offer went stale first; rejects when it cannot start.
 */
export type DaemonChatTurnResumeLauncher = (request: {
  readonly scope: ScopeKey;
  readonly chatId: string;
  readonly userMessageId: string;
  readonly attemptId: string;
  readonly isCurrent: () => boolean;
  /**
   * CAN-9199 L2-1': whether the offer is still current, without taking it
   * (`isCurrent` marks it dispatched). Absent, `isCurrent` is used.
   */
  readonly isOffered?: () => boolean;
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

/** This build's launcher: the daemon cannot start agent turns yet. */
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
  /** This process's resume offers; the daemon's own Stop makes them. */
  readonly resumes: StoppedTurnResumeService;
  readonly questionWaits?: DaemonChatQuestionWaits;
  readonly launchResume?: DaemonChatTurnResumeLauncher;
  /**
   * CAN-9199 CQ-2a: runs a question's settlement under its scope's deletion
   * fence once the lookup found the scope (the params name none, so the
   * host's module wrapper cannot); a fenced scope refuses it.
   */
  readonly admitScope?: <T>(
    scope: ScopeKey,
    run: () => Promise<T>,
  ) => Promise<T>;
  /**
   * CAN-9199 CQ-2a: the host's admission around the composed module (scope
   * deletion fences, scope-load recovery), as the queue module takes it.
   */
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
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

/**
 * CAN-7865, fail closed: on this daemon only the computer's own desktop
 * settles a chat question. Electron main refuses a remote controller's answer
 * before it sends one (`respondDaemonChatQuestion`), and `core.chat.write`
 * is the launching desktop's alone; this refusal holds in the handler itself
 * whatever the grants, before any storage is read.
 */
function refuseUnlessThisComputer(context: CanopyHandlerContext): void {
  if (context.caller.interfaceKind === 'desktop') return;
  throw new CanopyOperationError({
    kind: 'permission_denied',
    message: PERSON_HERE_MESSAGE,
    details: { reason: 'person_here_required' },
    retry: { kind: 'never' },
  });
}

/**
 * Whether a stored question settles only through its own form on this
 * computer (CAN-9055): a secret prompt or request, or an item this handler
 * cannot classify, which is never settled as if it were neither.
 */
function settlesOnlyInItsForm(question: PendingQuestion): boolean {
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

function questionError(
  kind: 'not_found' | 'failed_precondition',
  code: 'core.chat.question.notFound' | 'core.chat.question.invalidState',
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    code,
    message,
    retry:
      kind === 'not_found'
        ? { kind: 'never' }
        : { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
  });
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

  /** Scope id checks, workflow refusal and S11b confinement. */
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

  const respond = async (
    params: QuestionParams,
    context: CanopyHandlerContext,
  ): Promise<QuestionResult> => {
    requireDaemonOwner();
    refuseUnlessThisComputer(context);
    const { chatId, questionId, answers, dismissed } = params;
    const shapeValid =
      dismissed === true
        ? answers === undefined
        : answers !== undefined && Object.keys(answers).length > 0;
    if (!shapeValid)
      throw canopyInvalidArgumentError(QUESTION_ANSWER_SHAPE_MESSAGE);
    const repository = requireRepository();
    const search = options.getSearch();
    if (!search)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The chat lookup is unavailable.',
        retry: { kind: 'same_request', delayMs: 1_000 },
      });
    let readFailed = false;
    const live = waits.liveScope?.(questionId);
    let found: { scope: ScopeKey; question: PendingQuestion } | undefined;
    const candidates =
      live?.chatId === chatId
        ? [live.scope]
        : await search.scopesForChat(chatId, QUESTION_LOOKUP_LIMIT);
    for (const scope of candidates) {
      let state: ChatState;
      try {
        state = await readScope(repository, scope, chatId);
      } catch {
        // An unreadable scope must not hide the question in another one.
        readFailed = true;
        continue;
      }
      const question = state.tabsFile.pendingQuestions?.find(
        (item) => item.requestId === questionId && item.chatId === chatId,
      );
      if (question) {
        found = { scope, question };
        break;
      }
    }
    if (!found) {
      if (readFailed)
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: 'Chat state is unavailable.',
          retry: { kind: 'same_request', delayMs: 1_000 },
        });
      throw questionError(
        'not_found',
        'core.chat.question.notFound',
        'The question was not found.',
      );
    }
    const { question } = found;
    // CAN-9055: a secret prompt or request settles only through its own form.
    if (settlesOnlyInItsForm(question))
      throw canopyInvalidArgumentError(SECRET_REQUEST_MESSAGE);
    // CAN-7865 (Codex p6 I3): a row whose questions aren't questions is
    // neither answered nor dismissed (a dismissal deletes the row); it stays.
    if (!isStoredQuestionList(question.questions))
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.chat.question.invalidState',
        message: 'This question could not be read.',
        retry: { kind: 'never' },
      });
    if (question.answeredAt !== undefined)
      throw questionError(
        'failed_precondition',
        'core.chat.question.invalidState',
        'The question is already settled.',
      );
    // D7: an answer never commits for a provider that stopped listening.
    if (
      dismissed !== true &&
      question.delivery !== 'async' &&
      !waits.isOpen(questionId)
    )
      throw questionError(
        'failed_precondition',
        'core.chat.question.invalidState',
        'The question is already settled.',
      );
    if (dismissed !== true && question.delivery === 'async')
      throw executionUncomposed(
        'Answering an async question sends a message, which this daemon does not do yet.',
      );
    if (!waits.settle)
      throw executionUncomposed(
        'Settling a question requires live turn execution, which is not composed on this daemon.',
      );
    const settle = waits.settle;
    const run = (): Promise<QuestionResult> =>
      settle({
        scope: found.scope,
        chatId,
        question,
        response:
          dismissed === true
            ? { kind: 'dismiss' }
            : { kind: 'answer', answers: answers ?? {} },
        context,
      });
    return options.admitScope ? options.admitScope(found.scope, run) : run();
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
    const repository = requireRepository();
    const state = await readScope(repository, scope, params.chatId);
    const tab = state.tabsFile.tabs.find(({ id }) => id === params.chatId);
    const ledger = isInputLedger(tab?.inputDelivery)
      ? tab.inputDelivery
      : undefined;
    const row = ledger?.rows.find(({ id }) => id === params.rowId);
    if (!row || row.revision !== params.rowRevision)
      return {
        commandId: params.commandId,
        revision: await repository.getRevision(scope),
        outcome: 'conflict',
        reason: STALE_ROW,
      };
    throw executionUncomposed(
      'Message delivery actions require live turn execution, which is not composed on this daemon.',
    );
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
          context,
        });
        return dispatched;
      },
    );
    return result;
  };

  const built = defineRuntimeModule({
    name: DAEMON_CHAT_LIVE_TURN_MODULE,
    plane: 'core',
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
