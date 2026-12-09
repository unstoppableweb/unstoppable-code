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

/** Shown when no chat a remote Execute could use is free for the plan. */
export const REMOTE_PLAN_CHAT_UNAVAILABLE_MESSAGE =
  'No chat in this worktree can run this plan: each follows another plan or is in Plan mode. Start a new chat, then run it again.';

/**
 * Another computer implements only a chat's own plan (CAN-8727), so a remote
 * window's Execute goes to the chat that tracks it and is out of Plan mode:
 * the active one, else the first. A plan no chat tracks goes to the chat the owning-chat policy picks,
 * or the first chat, when it tracks no plan and is out of Plan mode
 * (CAN-9264).
 */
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
    // A chat still in Plan mode would plan instead of implementing.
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

/** Shown when the plan could not be approved before its linked send. */
export const PLAN_APPROVAL_FAILED_MESSAGE =
  "Couldn't approve this plan. Try again.";

export interface ImplementTrackedPlanOptions {
  /**
   * Called once with the chat that will receive the request, as soon as it is
   * chosen and before the send settles (for example to show it right away).
   */
  readonly onChatChosen?: (chatId: string) => void;
}

// One pending implementation per reviewed revision: a repeated click or a retry from
// the overflow menu joins the request already in flight.
const implementationsInFlight = new Map<string, Promise<{ chatId: string }>>();

/**
 * Implement a tracked plan in its own worktree's chat (never the globally
 * selected worktree's). The send carries a new attempt identity that main
 * registers durably with admission, so the Plans surfaces can follow that
 * exact turn. Main admits the link only for an approved revision, so a
 * plan awaiting review is approved first; a refused send then leaves it
 * Approved with Execute available. Resolves with the chat that received
 * the request; rejects when the message could not be sent.
 */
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
  // Snapshot the revision being implemented, and the message naming it from
  // the same plan, before any asynchronous step: a revision arriving midway
  // must not pair one revision's number with another's body.
  const attempt = createTrackedPlanImplementation(
    plan.id,
    plan.latestRevisionNumber,
  );
  const text = buildImplementPlanMessage(plan.content, attempt.revisionNumber);
  const chatId = isRemoteWindow()
    ? await resolveRemotePlanChatId(plan)
    : await resolveOwningWorktreeChatId({ projectId, worktreeId });
  if (!chatId) {
    throw new Error(OWNING_CHAT_UNAVAILABLE_MESSAGE);
  }
  const store = useChatStore.getState();
  store.switchTab(chatId, { projectId, worktreeId });
  try {
    options.onChatChosen?.(chatId);
  } catch {
    // Reporting the chosen chat (for example showing it) is best-effort and
    // must never keep the message from being sent.
  }
  if (plan.reviewStatus !== 'approved') {
    const approved = await updateTrackedPlanReview(
      {
        projectId,
        worktreeId,
        targetChatId: chatId,
        tab: { trackedPlanId: plan.id },
      },
      'approved',
    );
    if (approved === 'update-failed' || approved === 'skipped') {
      throw new Error(PLAN_APPROVAL_FAILED_MESSAGE);
    }
  }
  const disposition = await useChatStore.getState().dispatchChatCommand(
    { projectId, worktreeId },
    {
      type: 'chat.send_message',
      chatId,
      userMessageId: attempt.userMessageId,
      text,
      trackedPlanImplementation: attempt,
    },
    // The thrown refusal below is this follow-up's own report.
    { callerReportsFailure: true },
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
