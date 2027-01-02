import { randomUUID } from 'node:crypto';
import type { CanopyDispatcher } from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  chatPlanReviewOpenKey,
  isCoreChatPlanContentValue,
  PLAN_GRANTS,
  PlanWriteResultSchema,
  type CanopyCallerDescriptor,
  type CanopyJsonValue,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { openPlanReviewPatch } from './chat-plan-review';

export interface ClaudePlan {
  readonly scope: WorkerAgentTurnScope;
  readonly turnRunId: string;
  readonly input: Readonly<Record<string, unknown>>;
}

export interface UnsavedClaudePlan {
  readonly chatId: string;
  readonly turnRunId: string;
  readonly reason:
    | 'no_storage'
    | 'plan_too_large'
    | 'turn_not_current'
    | 'write_failed';
  readonly error?: string;
}

interface PlanScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

interface SavedPlan {
  readonly planId: string;
  readonly revisionNumber: number;
}

function writeUnsaved(details: UnsavedClaudePlan): void {
  process.stderr.write(
    `${JSON.stringify({
      level: 'warn',
      message: "A Claude turn's plan was not saved for review.",
      details,
    })}\n`,
  );
}

const planText = (input: ClaudePlan['input']): string =>
  typeof input.plan === 'string' ? input.plan : JSON.stringify(input, null, 2);

export function createDaemonClaudePlanProposals(options: {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly dispatcher: () => CanopyDispatcher;
  readonly caller: CanopyCallerDescriptor;
  readonly instruction: (
    scope: PlanScope,
    planId: string,
  ) => Promise<{ id: string; text: string } | null>;
  readonly logUnsaved?: (details: UnsavedClaudePlan) => void;
}): (plan: ClaudePlan) => Promise<boolean> {
  const logUnsaved = options.logUnsaved ?? writeUnsaved;
  const callOptions = (): {
    caller: CanopyCallerDescriptor;
    metadata: { idempotencyKey: string };
  } => ({
    caller: { ...options.caller, grants: [PLAN_GRANTS.write] },
    metadata: { idempotencyKey: randomUUID() },
  });

  const trackPlan = async (
    scope: PlanScope,
    chatId: string,
    content: string,
    reviewed: string | undefined,
  ): Promise<SavedPlan> => {
    const shared = {
      scope,
      source: 'claude' as const,
      content,
      reviewStatus: 'pending' as const,
      chatId,
      initiationSource: 'user' as const,
    };
    if (reviewed !== undefined) {
      const { plan } = PlanWriteResultSchema.parse(
        await options.dispatcher().instruction(
          'core.plan.update',
          {
            ...shared,
            planId: reviewed,
            approvedAt: null,
            dismissedAt: null,
          },
          callOptions(),
        ),
      );
      if (plan)
        return { planId: plan.id, revisionNumber: plan.latestRevisionNumber };
    }
    const { plan } = PlanWriteResultSchema.parse(
      await options
        .dispatcher()
        .instruction('core.plan.create', shared, callOptions()),
    );
    if (!plan) throw new Error('The plan was not created.');
    return { planId: plan.id, revisionNumber: plan.latestRevisionNumber };
  };

  const save = async ({
    scope: turnScope,
    turnRunId,
    input,
  }: ClaudePlan): Promise<UnsavedClaudePlan['reason'] | null> => {
    const repository = options.getRepository();
    if (!repository) return 'no_storage';
    if (!Object.values(input).every(isCoreChatPlanContentValue))
      return 'plan_too_large';
    const { chatId } = turnScope;
    const scope = {
      projectId: turnScope.workspaceId,
      worktreeId: turnScope.worktreeId,
    };
    const { tabsFile } = await repository.getState(scope, {
      chatIds: [chatId],
    });
    const shown = tabsFile.tabs.find(({ id }) => id === chatId);
    const reviewed =
      shown &&
      shown.kind !== 'file' &&
      shown.trackedPlanSource === 'claude' &&
      shown.trackedPlanReviewStatus === 'pending'
        ? (shown.trackedPlanId ?? undefined)
        : undefined;
    const tracked = await trackPlan(
      scope,
      chatId,
      planText(input),
      reviewed,
    ).catch(() => null);
    const instruction =
      tracked &&
      (await options.instruction(scope, tracked.planId).catch(() => null));
    const requestId = randomUUID();
    let opened = false;
    await repository.transactWith(
      scope,
      (current, _revision, { turnLaunchAttempts }) => {
        opened = false;
        const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
        if (
          !tab ||
          tab.kind === 'file' ||
          tab.readOnly ||
          !turnLaunchAttempts?.runHolding(chatId, turnRunId)
        )
          return [];
        const patch = openPlanReviewPatch(tab, {
          requestId,
          source: 'claude',
          reviewMode: 'manual',
          content: { ...input } as Record<string, CanopyJsonValue>,
          ...tracked,
          ...(instruction && { pendingSystemInstructions: [instruction] }),
        });
        if (!patch) return [];
        opened = true;
        return [{ type: 'tab.metadata_patched', tabId: chatId, patch }];
      },
      {
        source: 'provider',
        mutationId: chatPlanReviewOpenKey(chatId, requestId),
        chatIds: [chatId],
      },
    );
    return opened ? null : 'turn_not_current';
  };

  return async (plan) => {
    const failure = await save(plan).then(
      (reason) => reason && { reason },
      (error: unknown) => ({
        reason: 'write_failed' as const,
        error: error instanceof Error ? error.name : typeof error,
      }),
    );
    if (!failure) return true;
    logUnsaved({
      chatId: plan.scope.chatId,
      turnRunId: plan.turnRunId,
      ...failure,
    });
    return false;
  };
}
