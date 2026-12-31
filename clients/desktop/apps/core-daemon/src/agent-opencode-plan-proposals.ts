import { randomUUID } from 'node:crypto';
import type { CanopyDispatcher } from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  chatPlanReviewOpenKey,
  chatPlanReviewWithdrawKey,
  isCoreChatPlanContentValue,
  PLAN_GRANTS,
  PlanWriteResultSchema,
  type CanopyCallerDescriptor,
  type CoreChatPlanReview,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { openPlanReviewPatch, withdrawPlanReview } from './chat-plan-review';

export interface OpenCodePlan {
  readonly scope: WorkerAgentTurnScope;
  readonly turnRunId: string;
  readonly plan: string;
  readonly isCurrent: () => boolean;
}

type PlanInstruction = NonNullable<
  CoreChatPlanReview['pendingSystemInstructions']
>[number];

interface PlanScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export const OPENCODE_PLAN_TOO_LARGE =
  'This plan is too large to save for review. Ask for a shorter plan.';

export function createDaemonOpenCodePlanProposals(options: {
  readonly getRepository: () =>
    | Pick<ChatStateV2Repository, 'transactWith'>
    | undefined;
  readonly dispatcher: () => Pick<CanopyDispatcher, 'instruction'>;
  readonly caller: CanopyCallerDescriptor;
  readonly instruction: (
    scope: PlanScope,
    planId: string,
  ) => Promise<PlanInstruction | null>;
  readonly onError: (error: unknown, context: string) => void;
}): (plan: OpenCodePlan) => Promise<void> {
  const savePlan = async (
    scope: PlanScope,
    chatId: string,
    content: string,
    planId: string | undefined,
  ): Promise<{ planId: string; revisionNumber: number }> => {
    const shared = {
      scope,
      source: 'opencode' as const,
      content,
      reviewStatus: 'pending' as const,
      chatId,
      initiationSource: 'user' as const,
    };
    const call = (): {
      caller: CanopyCallerDescriptor;
      metadata: { idempotencyKey: string };
    } => ({
      caller: { ...options.caller, grants: [PLAN_GRANTS.write] },
      metadata: { idempotencyKey: randomUUID() },
    });
    const updated =
      planId === undefined
        ? null
        : PlanWriteResultSchema.parse(
            await options
              .dispatcher()
              .instruction(
                'core.plan.update',
                { ...shared, planId, approvedAt: null, dismissedAt: null },
                call(),
              ),
          ).plan;
    const plan =
      updated ??
      PlanWriteResultSchema.parse(
        await options
          .dispatcher()
          .instruction('core.plan.create', shared, call()),
      ).plan;
    if (!plan) throw new Error('The plan could not be saved.');
    return { planId: plan.id, revisionNumber: plan.latestRevisionNumber };
  };

  return async ({ scope: turn, turnRunId, plan, isCurrent }) => {
    if (!isCurrent()) return;
    if (!isCoreChatPlanContentValue(plan))
      throw new Error(OPENCODE_PLAN_TOO_LARGE);
    const repository = options.getRepository();
    if (!repository) throw new Error('The chat host has not started.');
    const { chatId } = turn;
    const scope = {
      projectId: turn.workspaceId,
      worktreeId: turn.worktreeId,
    };
    type Build = Parameters<typeof repository.transactWith>[1];
    type Tab = Parameters<Build>[0]['tabsFile']['tabs'][number];
    const change = (
      patchOf: (
        tab: Tab,
      ) => ReturnType<typeof withdrawPlanReview>['patch'] | null,
      mutationId: string,
    ): Promise<unknown> =>
      repository.transactWith(
        scope,
        (current, _revision, { turnLaunchAttempts }) => {
          const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
          if (
            !tab ||
            tab.kind === 'file' ||
            tab.readOnly ||
            !isCurrent() ||
            !turnLaunchAttempts?.runHolding(chatId, turnRunId)
          )
            return [];
          const patch = patchOf(tab);
          return patch
            ? [{ type: 'tab.metadata_patched', tabId: chatId, patch }]
            : [];
        },
        { source: 'provider', mutationId, chatIds: [chatId] },
      );

    let taken: ReturnType<typeof withdrawPlanReview>['result'] | undefined;
    await change(
      (tab) => {
        const withdrawn = withdrawPlanReview(tab);
        taken = withdrawn.result;
        return withdrawn.patch;
      },
      chatPlanReviewWithdrawKey(chatId, randomUUID()),
    );
    if (!taken || taken.outcome === 'not_in_plan_mode') return;
    const saved = await savePlan(
      scope,
      chatId,
      plan,
      taken.outcome === 'withdrawn' ? taken.planId : undefined,
    );
    const instruction = await options
      .instruction(scope, saved.planId)
      .catch((error: unknown): null => {
        options.onError(error, 'opencode-plan:file');
        return null;
      });
    const requestId = randomUUID();
    await change(
      (tab) =>
        openPlanReviewPatch(tab, {
          requestId,
          source: 'opencode',
          reviewMode: 'proposal',
          content: { plan, source: 'opencode' },
          ...saved,
          ...(instruction && { pendingSystemInstructions: [instruction] }),
        }),
      chatPlanReviewOpenKey(chatId, requestId),
    );
  };
}
