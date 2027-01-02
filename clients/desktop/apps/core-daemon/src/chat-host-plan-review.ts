import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_INGEST_GRANT,
  CORE_CHAT_PLAN_REVIEW_INSTRUCTION_DEFINITIONS,
  chatPlanReviewOpenKey,
  chatPlanReviewWithdrawKey,
  type CoreChatPlanReviewOpenParams,
  type CoreChatPlanReviewOpenResult,
  type CoreChatPlanReviewWithdrawParams,
  type CoreChatPlanReviewWithdrawResult,
} from '@canopy/protocol/canopy-core';
import { assertScopeServed } from './chat-host-lifecycle';
import {
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';
import { requireDaemonChatWriter } from './chat-host-scope';
import { daemonChatExecutionUncomposed } from './chat-host-sessions';
import {
  openPlanReviewPatch,
  withdrawPlanReview,
  type PlanPatch,
} from './chat-plan-review';

export const DAEMON_CHAT_PLAN_REVIEW_MODULE = 'core.daemon.chat-plan-review';

export const DAEMON_CHAT_PLAN_REVIEW_OPERATIONS = [
  'core.chat.planReview.open',
  'core.chat.planReview.withdraw',
] as const satisfies readonly (keyof typeof CORE_CHAT_PLAN_REVIEW_INSTRUCTION_DEFINITIONS)[];

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PersistedTab = ChatState['tabsFile']['tabs'][number];

export interface MainHostedPlanRuns {
  held(
    run: {
      readonly scope: ScopeKey;
      readonly chatId: string;
      readonly turnRunId: string;
    },
    leaseId: string,
  ):
    | {
        readonly writerRun: {
          ordered<T>(work: () => Promise<T>): Promise<T>;
        };
      }
    | undefined;
}

export interface DaemonChatPlanReviewModuleOptions {
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly mainHosted?: MainHostedPlanRuns;
  readonly confine?: (scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  }) => Promise<void>;
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
}

const turnNotHeld = (cause?: unknown): CanopyOperationError =>
  new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.chat.ingest.turnNotHeld',
      message: 'The plan turn has been superseded.',
      retry: { kind: 'never' },
    },
    cause,
  );

const isRunEnded = (error: unknown): boolean =>
  error instanceof Error && error.name === 'TurnNotHeldError';

type Params = CoreChatPlanReviewOpenParams | CoreChatPlanReviewWithdrawParams;

export function createDaemonChatPlanReviewModule(
  options: DaemonChatPlanReviewModuleOptions,
): RuntimeModule {
  const confine =
    options.confine ??
    ((scope: {
      readonly workspaceId: string;
      readonly worktreeId: string;
    }): Promise<void> =>
      assertDerivedChatStorageConfined(options.dataRoot, scope));

  const admitted = (
    params: Params,
    context: CanopyHandlerContext,
    key: string,
  ): { readonly scope: ScopeKey; readonly leaseId: string } => {
    if (
      !context.lease ||
      context.caller.interfaceKind !== 'desktop' ||
      !context.caller.grants.includes(CORE_CHAT_INGEST_GRANT)
    )
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: "Only the desktop app writes its own turns' plan reviews.",
        retry: { kind: 'never' },
      });
    requireDaemonChatWriter(options.ownership);
    if (
      params._meta.idempotencyKey !== key ||
      (context.metadata.idempotencyKey !== undefined &&
        context.metadata.idempotencyKey !== key)
    )
      throw canopyInvalidArgumentError(
        'The idempotency key does not match the request.',
      );
    const scope = {
      projectId: params.scope.projectId,
      worktreeId: params.scope.worktreeId,
    };
    try {
      validateChatScopeIds(scope.projectId, scope.worktreeId);
    } catch {
      throw canopyInvalidArgumentError('Invalid chat scope identifier.');
    }
    assertScopeServed(scope);
    return { scope, leaseId: context.lease.leaseId };
  };

  const write = async (
    params: Params,
    scope: ScopeKey,
    leaseId: string,
    plan: (tab: PersistedTab) => PlanPatch | null | undefined,
  ): Promise<void> => {
    const { chatId, turnRunId } = params;
    const key = { scope, chatId, turnRunId };
    const run = options.mainHosted?.held(key, leaseId);
    if (!run) throw turnNotHeld();
    const assertHeld = (): void => {
      if (options.mainHosted?.held(key, leaseId) !== run) throw turnNotHeld();
    };
    try {
      await confine({
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
      });
      await run.writerRun.ordered(async () => {
        assertHeld();
        const repository = options.getRepository();
        if (!repository)
          throw daemonChatExecutionUncomposed('The chat host is not composed.');
        await repository.transactWith(
          scope,
          (current) => {
            const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
            if (!tab || tab.kind === 'file' || tab.readOnly)
              throw new CanopyOperationError({
                kind: 'not_found',
                code: 'core.chat.ingest.chatNotFound',
                message: 'The plan chat is no longer available.',
                retry: { kind: 'never' },
              });
            if (
              current.runtimeByChatId[chatId]?.turn?.current?.id !== turnRunId
            )
              throw turnNotHeld();
            const patch = plan(tab);
            return patch
              ? [{ type: 'tab.metadata_patched', tabId: chatId, patch }]
              : [];
          },
          {
            source: 'provider',
            mutationId: params._meta.idempotencyKey,
            chatIds: [chatId],
            beforePublish: assertHeld,
          },
        );
      });
    } catch (error) {
      if (isRunEnded(error)) throw turnNotHeld(error);
      translateChatReadError(error, 'list');
    }
  };

  const outcomes = <T>(): KeyedOutcomes<T> =>
    new KeyedOutcomes<T>({
      forget: () => true,
      reusedError: () =>
        new CanopyOperationError({
          kind: 'conflict',
          message: 'This key already identifies another request.',
          retry: { kind: 'never' },
        }),
    });
  const opens = outcomes<CoreChatPlanReviewOpenResult>();
  const withdrawals = outcomes<CoreChatPlanReviewWithdrawResult>();
  const keyedContext = (
    context: CanopyHandlerContext,
    idempotencyKey: string,
  ): CanopyHandlerContext => ({
    ...context,
    metadata: { ...context.metadata, idempotencyKey },
  });

  const open = async (
    params: CoreChatPlanReviewOpenParams,
    context: CanopyHandlerContext,
  ): Promise<CoreChatPlanReviewOpenResult> => {
    const key = chatPlanReviewOpenKey(params.chatId, params.review.requestId);
    const { scope, leaseId } = admitted(params, context, key);
    return opens.run(
      keyedContext(context, key),
      { leaseId, ...params, _meta: undefined },
      async () => {
        let outcome: CoreChatPlanReviewOpenResult['outcome'] = 'opened';
        await write(params, scope, leaseId, (tab) => {
          const patch = openPlanReviewPatch(tab, params.review);
          outcome = patch ? 'opened' : 'not_in_plan_mode';
          return patch;
        });
        return { outcome };
      },
    );
  };

  const withdraw = async (
    params: CoreChatPlanReviewWithdrawParams,
    context: CanopyHandlerContext,
  ): Promise<CoreChatPlanReviewWithdrawResult> => {
    const key = chatPlanReviewWithdrawKey(params.chatId, params.withdrawalId);
    const { scope, leaseId } = admitted(params, context, key);
    return withdrawals.run(
      keyedContext(context, key),
      { leaseId, ...params, _meta: undefined },
      async () => {
        let result: CoreChatPlanReviewWithdrawResult = { outcome: 'none' };
        await write(params, scope, leaseId, (tab) => {
          const withdrawn = withdrawPlanReview(tab);
          result = withdrawn.result;
          return withdrawn.patch;
        });
        return result;
      },
    );
  };

  const module = defineRuntimeModule({
    name: DAEMON_CHAT_PLAN_REVIEW_MODULE,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_CHAT_PLAN_REVIEW_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.chat.planReview.open': open,
        'core.chat.planReview.withdraw': withdraw,
      },
      streams: {},
    },
  });
  return options.admit ? options.admit(module) : module;
}
