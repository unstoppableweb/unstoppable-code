import { resolveSendIdentity } from '@/stores/workspaceContextStore';
import { localSendOwner, ownsLocalSend } from '@/stores/chat/local-send-owner';
import type { TrackedPlanData } from '@canopy/desktop-shared/types';
import { CURSOR_PLAN_EXECUTION_UNAVAILABLE } from '@canopy/desktop-shared/plan-review';
import { isCursorPlanExecutionUnavailable } from '@canopy/app-core/client';
import { buildImplementPlanMessage } from '@canopy/ui-shared/lib';
import {
  OWNING_CHAT_SEND_REJECTED_MESSAGE,
  OWNING_CHAT_UNAVAILABLE_MESSAGE,
  resolveOwningWorktreeChatId,
} from '@/lib/chat/owningWorktreeChat';
import { isRemoteWindow } from '@/client/relay-call';
import { reconcileExecutedPlan } from '@/lib/plans/reconcile-tracked-plans';
import { useChatStore } from '@/stores/chatStore';
import {
  createTrackedPlanImplementation,
  beginPlanDispatch,
  PLAN_DISPATCH_BUSY_MESSAGE,
  updateTrackedPlanReview,
} from '@/stores/chat/plan-utils';

export const REMOTE_PLAN_CHAT_UNAVAILABLE_MESSAGE =
  'No chat in this worktree can run this plan: each follows another plan or is in Plan mode. Start a new chat, then run it again.';

async function resolveRemotePlanChatId(
  plan: TrackedPlanData,
): Promise<string | null> {
  const owning = await resolveOwningWorktreeChatId(plan);
  const worktree =
    useChatStore.getState().worktreeChats[
      `${plan.projectId}/${plan.worktreeId}`
    ];
  const tabs = (worktree?.tabs ?? []).filter(
    (tab) => tab.kind !== 'file' && !tab.readOnly,
  );
  const tracking = tabs.filter((tab) => tab.trackedPlanId === plan.id);
  if (tracking.length > 0) {
    const ready = tracking.filter((tab) => !tab.planMode);
    const chosen =
      ready.find((tab) => tab.id === worktree?.activeTabId) ?? ready[0];
    if (!chosen) throw new Error(REMOTE_PLAN_CHAT_UNAVAILABLE_MESSAGE);
    return chosen.id;
  }
  if (owning === null) return null;
  const free = [...tabs.filter((tab) => tab.id === owning), ...tabs].find(
    (tab) => !tab.trackedPlanId && !tab.planMode,
  );
  if (!free) throw new Error(REMOTE_PLAN_CHAT_UNAVAILABLE_MESSAGE);
  return free.id;
}

export const PLAN_APPROVAL_FAILED_MESSAGE =
  "Couldn't approve this plan. Try again.";

export interface ImplementTrackedPlanOptions {
  readonly onChatChosen?: (chatId: string) => void;
}

const implementationsInFlight = new Map<string, Promise<{ chatId: string }>>();

export function implementTrackedPlan(
  plan: TrackedPlanData,
  options: ImplementTrackedPlanOptions = {},
): Promise<{ chatId: string }> {
  if (isCursorPlanExecutionUnavailable(plan)) {
    return Promise.reject(new Error(CURSOR_PLAN_EXECUTION_UNAVAILABLE));
  }
  const key = `${plan.projectId}/${plan.worktreeId}/${plan.id}/${plan.latestRevisionNumber}`;
  const inFlight = implementationsInFlight.get(key);
  if (inFlight) return inFlight;
  const release = beginPlanDispatch(plan);
  if (!release) return Promise.reject(new Error(PLAN_DISPATCH_BUSY_MESSAGE));
  const implementation = implementLinkedPlan(plan, options).finally(() => {
    implementationsInFlight.delete(key);
    release();
  });
  implementationsInFlight.set(key, implementation);
  return implementation;
}

async function implementLinkedPlan(
  plan: TrackedPlanData,
  options: ImplementTrackedPlanOptions,
): Promise<{ chatId: string }> {
  const { projectId, worktreeId } = plan;
  const localAccountEpoch = localSendOwner(projectId);
  const attempt = createTrackedPlanImplementation(
    plan.id,
    plan.latestRevisionNumber,
  );
  const { reviewStatus } = plan;
  const text = buildImplementPlanMessage(plan.content, attempt.revisionNumber);
  const composerOwner =
    localAccountEpoch === undefined
      ? undefined
      : await resolveSendIdentity(localAccountEpoch);
  if (!ownsLocalSend(localAccountEpoch))
    throw new Error(OWNING_CHAT_UNAVAILABLE_MESSAGE);
  if (composerOwner === null)
    throw new Error(OWNING_CHAT_SEND_REJECTED_MESSAGE);
  const chatId = isRemoteWindow()
    ? await resolveRemotePlanChatId(plan)
    : await resolveOwningWorktreeChatId({ projectId, worktreeId });
  if (!ownsLocalSend(localAccountEpoch))
    throw new Error(OWNING_CHAT_UNAVAILABLE_MESSAGE);
  if (!chatId) {
    throw new Error(OWNING_CHAT_UNAVAILABLE_MESSAGE);
  }
  const store = useChatStore.getState();
  store.switchTab(chatId, { projectId, worktreeId });
  try {
    options.onChatChosen?.(chatId);
  } catch {}
  if (!ownsLocalSend(localAccountEpoch))
    throw new Error(OWNING_CHAT_UNAVAILABLE_MESSAGE);
  if (reviewStatus !== 'approved') {
    const approved = await updateTrackedPlanReview(
      {
        projectId,
        worktreeId,
        targetChatId: chatId,
        tab: {
          trackedPlanId: attempt.planId,
          latestRevisionNumber: attempt.revisionNumber,
        },
      },
      'approved',
      'implement',
      composerOwner,
    );
    if (typeof approved === 'object') throw new Error(approved.refused);
    if (approved === 'update-failed' || approved === 'skipped') {
      throw new Error(PLAN_APPROVAL_FAILED_MESSAGE);
    }
  }
  if (!ownsLocalSend(localAccountEpoch))
    throw new Error(OWNING_CHAT_UNAVAILABLE_MESSAGE);
  const disposition = await useChatStore.getState().dispatchChatCommand(
    { projectId, worktreeId },
    {
      type: 'chat.send_message',
      chatId,
      userMessageId: attempt.userMessageId,
      text,
      trackedPlanImplementation: attempt,
    },
    { callerReportsFailure: true, localAccountEpoch },
  );
  if (disposition !== 'accepted') {
    throw new Error(OWNING_CHAT_SEND_REJECTED_MESSAGE);
  }
  useChatStore
    .getState()
    .markTrackedPlanExecuted({ projectId, worktreeId, planId: plan.id });
  await reconcileExecutedPlan({ projectId, worktreeId, chatId }, plan.id);
  return { chatId };
}
