'use server';

import { headers } from 'next/headers';
import type {
  PlanCommentAnchor,
  SharedPlanDetail,
} from '@canopy/protocol/plans';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import {
  createPlanCommentThread,
  replyToPlanCommentThread,
  setPlanCommentThreadStatus,
} from '@/lib/plans/plan-comments';
import { getSharedPlan } from '@/lib/plans/plan-service';
import { PlanServiceError } from '@/lib/plans/plan-errors';
import { withServerActionLog } from '@/lib/observability/server-action';
import { SharedResourceAuthError } from '@/lib/shared-resources/shared-resource-auth';

// The uniform 404 the plan services throw for a missing or unreadable plan.
const PLAN_NOT_FOUND_MESSAGE = 'Plan not found';

export interface PlanCommentActionResult {
  ok: boolean;
  detail?: SharedPlanDetail;
  error?: string;
  /**
   * The plan is gone or no longer readable by this viewer (CAN-5904: the
   * owner stopped sharing it). The view replaces the plan with its empty
   * state and stops refetching.
   */
  notFound?: true;
}

// The failures `toResult` maps onto a user-facing message below: deliberate
// outcomes, not faults, so they are not logged as action failures.
function isMappedActionError(
  error: unknown,
): error is PlanServiceError | SharedResourceAuthError {
  return (
    error instanceof PlanServiceError ||
    // The `teams` gate on org-owned plan comments (CAN-2311) throws this from
    // `loadCommentablePlan`. Without it the lapse 403 — which names the org's
    // actual remedy ("Subscribe to {plan} to restore team features") — degrades
    // to the generic fallback below, so a member of a lapsed org would be told
    // only that saving failed. The REST route already surfaces it through
    // `serializePlanError`; this is the server-action path.
    error instanceof SharedResourceAuthError
  );
}

function withUser<T>(
  fn: (user: CurrentCanopyApiUser) => Promise<T>,
): Promise<T | null> {
  return withServerActionLog(
    'plans/actions',
    async () => {
      const user = await getCanopyApiUserForWebSession(await headers());
      if (!user) {
        return null;
      }
      return fn(user);
    },
    { isExpected: isMappedActionError },
  );
}

function toResult(
  detail: SharedPlanDetail | null,
  error?: unknown,
): PlanCommentActionResult {
  if (detail) {
    return { ok: true, detail };
  }
  // Only the plan-level 404: a reply or status change on a thread the owner's
  // sync removed answers 404 "Comment thread not found" while the plan is
  // still shared, and must not swap the view for the empty state.
  if (
    error instanceof PlanServiceError &&
    error.status === 404 &&
    error.message === PLAN_NOT_FOUND_MESSAGE
  ) {
    return { ok: false, error: error.message, notFound: true };
  }
  if (isMappedActionError(error)) {
    return { ok: false, error: error.message };
  }
  return { ok: false, error: 'Unable to save comment' };
}

/** Server action: author a new comment thread on a plan from the web. */
export async function createPlanCommentThreadAction(
  planId: string,
  body: string,
  anchor?: PlanCommentAnchor,
): Promise<PlanCommentActionResult> {
  try {
    const detail = await withUser((user) =>
      createPlanCommentThread(user, planId, { body, anchor }),
    );
    if (detail === null) {
      return { ok: false, error: 'You are not signed in' };
    }
    return toResult(detail);
  } catch (error) {
    return toResult(null, error);
  }
}

/** Server action: reply to an existing comment thread from the web. */
export async function replyToPlanCommentThreadAction(
  planId: string,
  threadId: string,
  body: string,
): Promise<PlanCommentActionResult> {
  try {
    const detail = await withUser((user) =>
      replyToPlanCommentThread(user, planId, threadId, body),
    );
    if (detail === null) {
      return { ok: false, error: 'You are not signed in' };
    }
    return toResult(detail);
  } catch (error) {
    return toResult(null, error);
  }
}

/**
 * Server action: refetch the authoritative `SharedPlanDetail` (CAN-394). Used by
 * the live `plan.detail` subscription and the manual Refresh button to pull
 * fresh state through the durable read path — no new merge logic.
 */
export async function refreshSharedPlanDetailAction(
  planId: string,
): Promise<PlanCommentActionResult> {
  try {
    const detail = await withUser((user) => getSharedPlan(user, planId));
    if (detail === null) {
      return { ok: false, error: 'You are not signed in' };
    }
    return toResult(detail);
  } catch (error) {
    return toResult(null, error);
  }
}

/** Server action: open or resolve a comment thread from the web. */
export async function setPlanCommentThreadStatusAction(
  planId: string,
  threadId: string,
  status: 'open' | 'resolved',
): Promise<PlanCommentActionResult> {
  try {
    const detail = await withUser((user) =>
      setPlanCommentThreadStatus(user, planId, threadId, status),
    );
    if (detail === null) {
      return { ok: false, error: 'You are not signed in' };
    }
    return toResult(detail);
  } catch (error) {
    return toResult(null, error);
  }
}
