import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  CORE_CHAT_PLAN_REVIEW_LIST_LIMITS,
  CORE_CHAT_PLAN_REVIEW_LIST_QUERY_DEFINITIONS,
  CoreChatPlanReviewListResultSchema,
  CoreChatWaitingPlanSchema,
  type CoreChatPlanReviewListResult,
  type CoreChatWaitingPlan,
} from '@canopy/protocol/canopy-core';
import {
  admitChatReadScope,
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';

export const DAEMON_CHAT_PLAN_REVIEW_LIST_OPERATIONS = [
  'core.chat.planReview.list',
] as const;

export interface DaemonChatPlanReviewListModuleOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly dataRoot: string;
  readonly confine?: typeof assertDerivedChatStorageConfined;
}

type StoredChat = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];

export function projectWaitingPlan(
  tab: StoredChat,
): CoreChatWaitingPlan | 'unreadable' | undefined {
  const exit: unknown = tab.pendingPlanExit;
  if (exit === undefined || exit === null) return undefined;
  if (typeof exit !== 'object' || Array.isArray(exit)) return 'unreadable';
  const source: unknown = Reflect.get(exit, 'source');
  const reviewMode: unknown = Reflect.get(exit, 'reviewMode');
  const present = <T>(value: T | null | undefined): T | undefined =>
    value === null ? undefined : value;
  const parsed = CoreChatWaitingPlanSchema.safeParse({
    chatId: tab.id,
    pendingPlanExit: {
      ...(source === undefined || source === null ? {} : { source }),
      ...(reviewMode === undefined || reviewMode === null
        ? {}
        : { reviewMode }),
    },
    pendingPlanExitRequestId: present(tab.pendingPlanExitRequestId),
    trackedPlanId: present(tab.trackedPlanId),
    trackedPlanSource: present(tab.trackedPlanSource),
    trackedPlanReviewStatus: present(tab.trackedPlanReviewStatus),
    latestRevisionNumber: present(tab.latestRevisionNumber),
  });
  return parsed.success ? parsed.data : 'unreadable';
}

const chatIdSchema =
  CoreChatPlanReviewListResultSchema.shape.unreadable.element;

export function listWaitingPlans(
  tabs: readonly StoredChat[],
): CoreChatPlanReviewListResult {
  const plans: CoreChatWaitingPlan[] = [];
  const unreadable: string[] = [];
  for (const tab of tabs) {
    if ((tab.kind ?? 'chat') !== 'chat') continue;
    if (!chatIdSchema.safeParse(tab.id).success) continue;
    const plan = projectWaitingPlan(tab);
    if (plan === 'unreadable') unreadable.push(tab.id);
    else if (plan) plans.push(plan);
  }
  if (
    plans.length > CORE_CHAT_PLAN_REVIEW_LIST_LIMITS.chats ||
    unreadable.length > CORE_CHAT_PLAN_REVIEW_LIST_LIMITS.chats
  )
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'This chat list holds more waiting plans than can be read.',
      retry: { kind: 'never' },
    });
  return { plans, unreadable };
}

export function createDaemonChatPlanReviewListModule(
  options: DaemonChatPlanReviewListModuleOptions,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.daemon.chat-plan-review-list',
    plane: 'core',
    definitions: {
      queries: {
        'core.chat.planReview.list':
          CORE_CHAT_PLAN_REVIEW_LIST_QUERY_DEFINITIONS[
            'core.chat.planReview.list'
          ],
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.chat.planReview.list': async (
          { scope },
          context,
        ): Promise<CoreChatPlanReviewListResult> => {
          admitChatReadScope(scope, context.caller);
          const repository = options.getRepository();
          if (!repository)
            throw new CanopyOperationError({
              kind: 'unavailable',
              message: 'The daemon chat state host is not ready.',
              retry: { kind: 'never' },
            });
          let tabs: readonly StoredChat[];
          try {
            await (options.confine ?? assertDerivedChatStorageConfined)(
              options.dataRoot,
              scope,
            );
            ({
              tabsFile: { tabs },
            } = await repository.getState(
              { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
              { chatIds: [] },
              { initializeIfMissing: false },
            ));
          } catch (error) {
            return translateChatReadError(error, 'list');
          }
          return listWaitingPlans(tabs);
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
