import { randomUUID } from 'node:crypto';
import type { PlanExitRequestEvent } from '@canopy/desktop-shared/types';
import { logMainProcessWarn } from '../lib/main-process-logging';

export async function commitPendingPlanExit(
  event: PlanExitRequestEvent,
): Promise<void> {
  try {
    const { openDaemonPlanReview } =
      await import('../canopy-runtime/daemon-chat-plan-review-route');
    if (!(await openDaemonPlanReview(event)))
      throw new Error('The plan chat is no longer available.');
  } catch (error) {
    logMainProcessWarn(
      `[chat-state] Failed to persist plan exit ${event.requestId}`,
      error,
    );
    throw error;
  }
}

interface OpenCodePlanProposalRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  plan: string;
  userMessageId?: string;
  isCurrent: () => boolean;
  presentPlanExit: (event: PlanExitRequestEvent) => void;
}

interface OpenCodeReviewStore {
  takeBack(): Promise<{ readonly planId?: string } | null>;
  open(event: PlanExitRequestEvent): Promise<boolean>;
}

async function daemonReviewStore(
  request: OpenCodePlanProposalRequest,
): Promise<OpenCodeReviewStore> {
  const { assertPlanFits, openDaemonPlanReview, withdrawDaemonPlanReview } =
    await import('../canopy-runtime/daemon-chat-plan-review-route');
  assertPlanFits({ plan: request.plan });
  return {
    async takeBack() {
      const taken = await withdrawDaemonPlanReview(request, request.isCurrent);
      if (!taken || taken.outcome === 'not_in_plan_mode') return null;
      return taken.outcome === 'withdrawn' ? { planId: taken.planId } : {};
    },
    open: (event) =>
      openDaemonPlanReview(
        {
          ...event,
          ...(request.userMessageId !== undefined && {
            turnUserMessageId: request.userMessageId,
          }),
        },
        request.isCurrent,
      ),
  };
}

export async function publishOpenCodePlanProposal(
  request: OpenCodePlanProposalRequest,
): Promise<void> {
  if (!request.isCurrent()) return;
  const { isCoworkWorkspace } = await import('../lib/workspace-registry');
  if (isCoworkWorkspace(request.projectId)) return;
  const { planModeTrackedPlans } =
    await import('../canopy-runtime/plan-host-writers');
  const { buildPlanFileSystemInstruction } =
    await import('../lib/plan-system-instructions');
  const { getAttentionTracker } = await import('./attention-tracker');
  const store = await daemonReviewStore(request);
  const scope = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
  };
  const planRequest = {
    ...scope,
    chatId: request.chatId,
    source: 'opencode' as const,
    content: request.plan,
    reviewStatus: 'pending' as const,
    initiationSource: 'user' as const,
  };
  const taken = await store.takeBack();
  if (!taken) return;
  const updated = taken.planId
    ? await planModeTrackedPlans.updateTrackedPlan({
        ...planRequest,
        planId: taken.planId,
        approvedAt: null,
        dismissedAt: null,
      })
    : null;
  const plan =
    updated ?? (await planModeTrackedPlans.createTrackedPlan(planRequest));
  const instruction = await buildPlanFileSystemInstruction({
    ...scope,
    planId: plan.id,
  }).catch((error: unknown) => {
    logMainProcessWarn(
      `[chat-state] Failed to prepare the plan file for plan ${plan.id}`,
      error,
    );
    return null;
  });
  if (!request.isCurrent()) return;
  const event: PlanExitRequestEvent = {
    ...scope,
    chatId: request.chatId,
    requestId: randomUUID(),
    source: 'opencode',
    reviewMode: 'proposal',
    planId: plan.id,
    revisionNumber: plan.latestRevisionNumber,
    toolInput: { plan: request.plan, source: 'opencode' },
    ...(instruction ? { pendingSystemInstructions: [instruction] } : {}),
  };
  if (!(await store.open(event))) return;
  request.presentPlanExit(event);
  getAttentionTracker().mark({
    ...scope,
    chatId: request.chatId,
    state: 'needs_input',
    reason: 'plan_review',
    sourceId: 'plan-review',
  });
}
