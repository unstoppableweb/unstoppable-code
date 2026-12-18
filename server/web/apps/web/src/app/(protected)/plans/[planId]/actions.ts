'use server';

import { headers } from 'next/headers';
import type {
  PlanCommentAnchor,
  SharedPlanDetail,
} from '@canopy/protocol/plans';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { resolveGatedWebSessionViewer } from '@/lib/plans/plan-web-session';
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
  /**
   * The viewer's two-factor proof has expired (CAN-10296): nothing was read or
   * written. The view reloads, so the protected route asks them to verify.
   */
  twoFactorRequired?: true;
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

const TWO_FACTOR_REQUIRED = Symbol('two-factor-required');

// The protected route's gate, in its order (resolveGatedWebSessionViewer): a
// session, an ACTIVE non-guest account, then the two-factor proof. The plan
// stream applies the same.
function withUser<T>(
  fn: (user: CurrentCanopyApiUser) => Promise<T>,
): Promise<T | null | typeof TWO_FACTOR_REQUIRED> {
  return withServerActionLog(
    'plans/actions',
    async () => {
      const viewer = await resolveGatedWebSessionViewer(await headers());
      switch (viewer.status) {
        case 'signed-out':
          return null;
        case 'two-factor-required':
          return TWO_FACTOR_REQUIRED;
        case 'ok':
          return fn(viewer.user);
      }
    },
    { isExpected: isMappedActionError },
  );
}

/** Runs one plan action for the session's viewer and maps its outcome. */
async function runAction(
  fn: (user: CurrentCanopyApiUser) => Promise<SharedPlanDetail>,
): Promise<PlanCommentActionResult> {
  try {
    const detail = await withUser(fn);
    if (detail === TWO_FACTOR_REQUIRED) {
      return { ok: false, twoFactorRequired: true };
    }
    if (detail === null) {
      return { ok: false, error: 'You are not signed in' };
    }
    return toResult(detail);
  } catch (error) {
    return toResult(null, error);
  }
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
  return runAction((user) =>
    createPlanCommentThread(user, planId, { body, anchor }),
  );
}

/** Server action: reply to an existing comment thread from the web. */
export async function replyToPlanCommentThreadAction(
  planId: string,
  threadId: string,
  body: string,
): Promise<PlanCommentActionResult> {
  return runAction((user) =>
    replyToPlanCommentThread(user, planId, threadId, body),
  );
}

/**
 * Server action: refetch the authoritative `SharedPlanDetail` (CAN-394). Used by
 * the live `plan.detail` subscription and the manual Refresh button to pull
 * fresh state through the durable read path — no new merge logic.
 */
export async function refreshSharedPlanDetailAction(
  planId: string,
): Promise<PlanCommentActionResult> {
  return runAction((user) => getSharedPlan(user, planId));
}

/** Server action: open or resolve a comment thread from the web. */
export async function setPlanCommentThreadStatusAction(
  planId: string,
  threadId: string,
  status: 'open' | 'resolved',
): Promise<PlanCommentActionResult> {
  return runAction((user) =>
    setPlanCommentThreadStatus(user, planId, threadId, status),
  );
}
