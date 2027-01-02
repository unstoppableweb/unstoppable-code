import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import {
  planChatTurnPauseCommit,
  planPendingQuestionConsume,
  planPendingQuestionUpsert,
  type PendingQuestionConsumed,
  type PendingQuestionSettlement,
} from '@canopy/core-runtime/node/chat/state/services/chat-turn-effects';
import type { ChatQueueService } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_INGEST_GRANT,
  CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_PENDING_QUESTION_CONSUME_SCHEMA_REVISION,
  CoreChatAnsweredQuestionSchema,
  type CanopyCallerDescriptor,
  type CanopySchemaOutput,
  type CoreChatAnsweredQuestion,
  type CoreChatQueueAuthenticationPauseCommitParamsSchema,
  type CoreChatQueueAuthenticationPauseCommitResultSchema,
  type CoreChatQueueMemoryHoldSetParamsSchema,
  type CoreChatQueueMemoryHoldSetResultSchema,
  type CoreChatPendingQuestionConsumeParamsSchema,
  type CoreChatPendingQuestionConsumeResultSchema,
  type CoreChatPendingQuestionUpsertParamsSchema,
  type CoreChatPendingQuestionUpsertResultSchema,
  type CoreChatTurnPauseCommitParamsSchema,
  type CoreChatTurnPauseCommitResultSchema,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import { settlesOnlyInItsForm } from './chat-host-live-turns';
import { commitDaemonAuthenticationPause } from './chat-host-queue';
import { daemonQuestionOpenMutationId } from './chat-host-question-waits';
import {
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';
import { daemonChatExecutionUncomposed } from './chat-host-sessions';
import { assertWorkflowTurnsOpen } from './chat-host-workflow-scopes';
import type { DaemonMemoryHold } from './chat-host-memory-hold';
import type { DaemonChatMainHosted } from './chat-turn-main-hosted';

export const DAEMON_CHAT_INGEST_MODULE = 'core.daemon.chat-ingest';

export const DAEMON_CHAT_INGEST_OPERATIONS = [
  'core.chat.queue.authenticationPause.commit',
  'core.chat.queue.memoryHold.set',
  'core.chat.pendingQuestion.upsert',
  'core.chat.pendingQuestion.consume',
  'core.chat.turnPause.commit',
] as const;

export const DAEMON_CHAT_INGEST_PEER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = Object.freeze([CORE_CHAT_INGEST_GRANT]);

const MAX_REMEMBERED_KEYS = 4_096;

type PauseParams = CanopySchemaOutput<
  typeof CoreChatTurnPauseCommitParamsSchema
>;
type PauseResult = CanopySchemaOutput<
  typeof CoreChatTurnPauseCommitResultSchema
>;

type UpsertParams = CanopySchemaOutput<
  typeof CoreChatPendingQuestionUpsertParamsSchema
>;
type UpsertResult = CanopySchemaOutput<
  typeof CoreChatPendingQuestionUpsertResultSchema
>;
type ConsumeParams = CanopySchemaOutput<
  typeof CoreChatPendingQuestionConsumeParamsSchema
>;
type ConsumeResult = CanopySchemaOutput<
  typeof CoreChatPendingQuestionConsumeResultSchema
>;
type AuthenticationPauseParams = CanopySchemaOutput<
  typeof CoreChatQueueAuthenticationPauseCommitParamsSchema
>;
type AuthenticationPauseResult = CanopySchemaOutput<
  typeof CoreChatQueueAuthenticationPauseCommitResultSchema
>;
type MemoryHoldParams = CanopySchemaOutput<
  typeof CoreChatQueueMemoryHoldSetParamsSchema
>;
type MemoryHoldResult = CanopySchemaOutput<
  typeof CoreChatQueueMemoryHoldSetResultSchema
>;
type IngestParams = PauseParams | UpsertParams | ConsumeParams;
type ScopeKey = { readonly projectId: string; readonly worktreeId: string };
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PendingQuestion = NonNullable<
  ChatState['tabsFile']['pendingQuestions']
>[number];
type Mutation = Parameters<ChatStateV2Repository['transact']>[1][number];

export interface DaemonChatIngestModuleOptions {
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly getQueue?: () => ChatQueueService | undefined;
  readonly mainHosted?: Pick<DaemonChatMainHosted, 'commitPause'>;
  readonly memoryHold?: DaemonMemoryHold;
  readonly now?: () => number;
  readonly daemonHoldsQuestion?: (requestId: string) => boolean;
  readonly daemonRunsTurn?: (
    scope: ScopeKey,
    chatId: string,
    turnRunId: string,
  ) => boolean;
  readonly confine?: (scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  }) => Promise<void>;
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
}

export function turnPauseCommitKey(
  params: Pick<
    PauseParams,
    'chatId' | 'turnId' | 'ownerKind' | 'type' | 'ownerId'
  >,
): string {
  return `pause:${params.chatId}:${params.turnId ?? ''}:${params.ownerKind}:${params.type}:${params.ownerId}`;
}

export function pendingQuestionUpsertKey(
  chatId: string,
  requestId: string,
): string {
  return `question:${chatId}:${requestId}`;
}

export function pendingQuestionConsumeKey(
  chatId: string,
  requestId: string,
): string {
  return `question-consume:${chatId}:${requestId}`;
}

const chatNotFound = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'not_found',
    code: 'core.chat.ingest.chatNotFound',
    message: 'The chat was not found in this scope.',
    retry: { kind: 'never' },
  });
const daemonOwnsTurn = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.ingest.daemonOwnsTurn',
    message: "This chat's turn runs in the background service.",
    retry: { kind: 'never' },
  });

export function ownershipRefusal(
  ownership: readonly StorageOwnershipRow[],
): CanopyOperationError | undefined {
  const namespace = !evaluateStorageWrite(
    'chat_storage_v2',
    'daemon',
    ownership,
  ).allowed
    ? 'chat_storage_v2'
    : !evaluateStorageWrite('chat_storage_manifests', 'daemon', ownership)
          .allowed
      ? 'chat_storage_manifests'
      : undefined;
  return namespace
    ? new CanopyOperationError({
        kind: 'capability_unavailable',
        message:
          'The daemon does not own chat storage under the current ownership rows.',
        details: { reason: 'ownership', namespace },
        retry: { kind: 'never' },
      })
    : undefined;
}

function keyedOutcomes<Result>(): (
  scope: ScopeKey,
  key: string,
  asked: string,
  run: () => Promise<Result>,
) => Promise<Result> {
  const remembered = new Map<
    string,
    { readonly asked: string; readonly outcome: Promise<Result> }
  >();
  return async (scope, key, asked, run) => {
    const memory = JSON.stringify([scope.projectId, scope.worktreeId, key]);
    const prior = remembered.get(memory);
    if (prior) {
      if (prior.asked === asked) return prior.outcome;
      throw new CanopyOperationError({
        kind: 'conflict',
        message: 'This key already identifies another request.',
        retry: { kind: 'never' },
      });
    }
    const entry = { asked, outcome: run() };
    remembered.set(memory, entry);
    while (remembered.size > MAX_REMEMBERED_KEYS) {
      const oldest = remembered.keys().next().value;
      if (oldest === undefined) break;
      remembered.delete(oldest);
    }
    try {
      return await entry.outcome;
    } catch (error) {
      if (remembered.get(memory) === entry) remembered.delete(memory);
      throw error;
    }
  };
}

export function createDaemonChatIngestModule(
  options: DaemonChatIngestModuleOptions,
): RuntimeModule {
  const now = options.now ?? Date.now;
  const confine =
    options.confine ??
    ((scope: {
      readonly workspaceId: string;
      readonly worktreeId: string;
    }): Promise<void> =>
      assertDerivedChatStorageConfined(options.dataRoot, scope));
  const admittedScope = (
    params: Pick<IngestParams, 'scope'>,
    context: CanopyHandlerContext,
  ): ScopeKey => {
    const refusal = ownershipRefusal(options.ownership);
    if (refusal) throw refusal;
    if (context.caller.interfaceKind !== 'desktop')
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: "Only this computer writes its own turns' chat state.",
        retry: { kind: 'never' },
      });
    const scope = {
      projectId: params.scope.projectId,
      worktreeId: params.scope.worktreeId,
    };
    try {
      validateChatScopeIds(scope.projectId, scope.worktreeId);
    } catch {
      throw canopyInvalidArgumentError('Invalid chat scope identifier.');
    }
    assertWorkflowTurnsOpen(scope);
    return scope;
  };
  const admitted = (
    params: IngestParams,
    context: CanopyHandlerContext,
    key: string,
  ): ScopeKey => {
    const scope = admittedScope(params, context);
    if (params._meta.idempotencyKey !== key)
      throw canopyInvalidArgumentError(
        'The idempotency key does not match the request.',
      );
    return scope;
  };

  const confined = async (scope: ScopeKey): Promise<ChatStateV2Repository> => {
    try {
      await confine({
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
      });
    } catch (error) {
      translateChatReadError(error, 'list');
    }
    const repository = options.getRepository();
    if (!repository)
      throw daemonChatExecutionUncomposed('The chat host is not composed.');
    return repository;
  };

  const write = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    params: IngestParams,
    signal: AbortSignal,
    plan: (
      current: ChatState,
      turnId: string | undefined,
    ) => Mutation[] | CanopyOperationError,
    turnId: string | undefined,
    keepsRow = false,
  ): Promise<void> => {
    let refusal: CanopyOperationError | undefined;
    type Turn = NonNullable<ReturnType<typeof planChatTurnPauseCommit>>['turn'];
    const commit = async (bound: string | undefined): Promise<Turn> => {
      let turn: Turn;
      await repository.transactWith(
        scope,
        (current) => {
          refusal = undefined;
          turn = undefined;
          const planned = current.tabsFile.tabs.some(
            ({ id, kind }) => id === params.chatId && kind !== 'file',
          )
            ? plan(current, bound)
            : chatNotFound();
          if (Array.isArray(planned)) {
            const running =
              current.runtimeByChatId[params.chatId]?.turn?.current?.id;
            if (bound !== undefined && running !== bound)
              return planned.filter(({ type }) => type !== 'runtime.patched');
            for (const mutation of planned)
              if (mutation.type === 'runtime.patched')
                turn = mutation.runtime.turn;
            return planned;
          }
          refusal = planned;
          return [];
        },
        {
          source: 'provider',
          mutationId: params._meta.idempotencyKey,
          chatIds: [params.chatId],
        },
      );
      return turn;
    };
    let held: Awaited<ReturnType<DaemonChatMainHosted['commitPause']>> =
      'committed';
    try {
      if (options.mainHosted)
        held = await options.mainHosted.commitPause(
          { scope, chatId: params.chatId },
          turnId,
          commit,
          signal,
        );
      else await commit(turnId);
      if (held === 'turn_not_held' && keepsRow) {
        await commit(turnId);
        held = 'committed';
      }
    } catch (error) {
      translateChatReadError(error, 'list');
    }
    if (held === 'turn_not_held')
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: 'The pause names a turn this chat no longer runs.',
        retry: { kind: 'never' },
      });
    if (refusal) throw refusal;
  };

  const pauses = keyedOutcomes<PauseResult>();
  const turnPauseCommit = async (
    params: PauseParams,
    context: CanopyHandlerContext,
  ): Promise<PauseResult> => {
    const key = turnPauseCommitKey(params);
    const scope = admitted(params, context, key);
    return pauses(scope, key, key, async () => {
      await write(
        await confined(scope),
        scope,
        params,
        context.signal,
        (current, turnId) => {
          const runtime = planChatTurnPauseCommit(
            current.runtimeByChatId[params.chatId],
            {
              type: params.type,
              ownerKind: params.ownerKind,
              ownerId: params.ownerId,
              ...(turnId !== undefined && { turnId }),
            },
            now(),
          );
          return runtime
            ? [{ type: 'runtime.patched', chatId: params.chatId, runtime }]
            : [];
        },
        params.turnId,
      );
      return { committed: true };
    });
  };

  const openedByDaemon = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    requestId: string,
  ): Promise<boolean> => {
    try {
      return await repository.hasMutation(
        scope,
        daemonQuestionOpenMutationId(requestId),
      );
    } catch (error) {
      return translateChatReadError(error, 'list');
    }
  };

  const upserts = keyedOutcomes<UpsertResult>();
  const pendingQuestionUpsert = async (
    params: UpsertParams,
    context: CanopyHandlerContext,
  ): Promise<UpsertResult> => {
    const { chatId, turnRunId, question } = params;
    const { requestId } = question;
    const key = pendingQuestionUpsertKey(chatId, requestId);
    const scope = admitted(params, context, key);
    const asked = stableStringify([turnRunId, question]);
    return upserts(scope, key, asked, async () => {
      const repository = await confined(scope);
      if (await openedByDaemon(repository, scope, requestId))
        throw daemonOwnsTurn();
      await write(
        repository,
        scope,
        params,
        context.signal,
        (current) =>
          options.daemonHoldsQuestion?.(requestId) ||
          options.daemonRunsTurn?.(scope, chatId, turnRunId)
            ? daemonOwnsTurn()
            : planPendingQuestionUpsert(
                current,
                { ...question, chatId },
                now(),
              ),
        turnRunId,
        true,
      );
      return { upserted: true };
    });
  };

  const recordOf = (
    row: PendingQuestion | undefined,
  ): CoreChatAnsweredQuestion | undefined => {
    if (row === undefined) return undefined;
    const { requestId, chatId, questions, answeredAt } = row;
    return CoreChatAnsweredQuestionSchema.safeParse({
      requestId,
      chatId,
      questions,
      answers: row.answers ?? [],
      answeredAt,
      ...(row.dismissedAt !== undefined && { dismissedAt: row.dismissedAt }),
      ...(row.toolUseId !== undefined && { toolUseId: row.toolUseId }),
    }).data;
  };

  const answeredRow = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    chatId: string,
    requestId: string,
  ): Promise<PendingQuestion | undefined> => {
    try {
      const state = await repository.getState(scope, { chatIds: [chatId] });
      return state.tabsFile.pendingQuestions?.find(
        (row) =>
          row.requestId === requestId &&
          row.chatId === chatId &&
          row.answeredAt !== undefined,
      );
    } catch (error) {
      return translateChatReadError(error, 'list');
    }
  };

  const consumes = keyedOutcomes<ConsumeResult>();
  const pendingQuestionConsume = async (
    params: ConsumeParams,
    context: CanopyHandlerContext,
  ): Promise<ConsumeResult> => {
    const { chatId, turnRunId, requestId } = params;
    const settlement: PendingQuestionSettlement | undefined =
      params.settlement && {
        answers: params.settlement.answers,
        ...(params.settlement.remoteAnswer && {
          remoteAnswerTurnId: turnRunId,
        }),
      };
    const key = pendingQuestionConsumeKey(chatId, requestId);
    const scope = admitted(params, context, key);
    const outcome = await consumes(scope, key, turnRunId, async () => {
      const repository = await confined(scope);
      if (await openedByDaemon(repository, scope, requestId))
        throw daemonOwnsTurn();
      type Settled = {
        consumed: PendingQuestionConsumed;
        question?: PendingQuestion;
      };
      let settled: Settled | undefined;
      await write(
        repository,
        scope,
        params,
        context.signal,
        (current) => {
          if (options.daemonHoldsQuestion?.(requestId)) return daemonOwnsTurn();
          if (
            settlement &&
            current.tabsFile.pendingQuestions?.some(
              (row) =>
                row.requestId === requestId &&
                row.chatId === chatId &&
                row.answeredAt === undefined &&
                settlesOnlyInItsForm(row),
            )
          )
            return canopyInvalidArgumentError(
              'A secret question is settled through its own form.',
            );
          const plan = planPendingQuestionConsume(
            current,
            chatId,
            requestId,
            now(),
            settlement,
          );
          settled = plan;
          return plan.mutations;
        },
        turnRunId,
        true,
      );
      const result: Settled =
        settled ??
        (await answeredRow(repository, scope, chatId, requestId).then(
          (row): Settled =>
            row
              ? { consumed: 'retained', question: row }
              : { consumed: 'absent' },
        ));
      const question = recordOf(result.question);
      return { consumed: result.consumed, ...(question && { question }) };
    });
    return settlement ? outcome : { consumed: outcome.consumed };
  };

  const authenticationPauseCommit = async (
    params: AuthenticationPauseParams,
    context: CanopyHandlerContext,
  ): Promise<AuthenticationPauseResult> => {
    const scope = admittedScope(params, context);
    if (!isValidId(params.chatId))
      throw canopyInvalidArgumentError('Invalid chat identifier.');
    const repository = await confined(scope);
    const queue = options.getQueue?.();
    if (!queue)
      throw daemonChatExecutionUncomposed('The chat host is not composed.');
    return {
      attemptId: await commitDaemonAuthenticationPause(
        queue,
        repository,
        { ...scope, chatId: params.chatId },
        params.change,
        context,
      ),
    };
  };

  const memoryHoldSet = (
    params: MemoryHoldParams,
    context: CanopyHandlerContext,
  ): Promise<MemoryHoldResult> => {
    if (context.caller.interfaceKind !== 'desktop')
      return Promise.reject(
        new CanopyOperationError({
          kind: 'permission_denied',
          message:
            "Only this computer's desktop app holds new turns for memory.",
          retry: { kind: 'never' },
        }),
      );
    const hold = options.memoryHold;
    if (!hold)
      return Promise.reject(
        daemonChatExecutionUncomposed('The chat host is not composed.'),
      );
    hold.set(params.held);
    return Promise.resolve({ held: params.held });
  };

  const built = defineRuntimeModule({
    name: DAEMON_CHAT_INGEST_MODULE,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.chat.queue.authenticationPause.commit':
          CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS[
            'core.chat.queue.authenticationPause.commit'
          ],
        'core.chat.queue.memoryHold.set':
          CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS[
            'core.chat.queue.memoryHold.set'
          ],
        'core.chat.pendingQuestion.upsert':
          CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS[
            'core.chat.pendingQuestion.upsert'
          ],
        'core.chat.pendingQuestion.consume':
          CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS[
            'core.chat.pendingQuestion.consume'
          ],
        'core.chat.turnPause.commit':
          CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS[
            'core.chat.turnPause.commit'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.chat.queue.authenticationPause.commit': authenticationPauseCommit,
        'core.chat.queue.memoryHold.set': memoryHoldSet,
        'core.chat.pendingQuestion.upsert': pendingQuestionUpsert,
        'core.chat.pendingQuestion.consume': pendingQuestionConsume,
        'core.chat.turnPause.commit': turnPauseCommit,
      },
      streams: {},
    },
    schemaRevisions: {
      'core.chat.pendingQuestion.consume':
        CORE_CHAT_PENDING_QUESTION_CONSUME_SCHEMA_REVISION,
    },
  });
  return options.admit ? options.admit(built) : built;
}
