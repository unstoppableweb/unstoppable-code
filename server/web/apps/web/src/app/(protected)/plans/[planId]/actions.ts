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

const PLAN_NOT_FOUND_MESSAGE = 'Plan not found';

export interface PlanCommentActionResult {
  ok: boolean;
  detail?: SharedPlanDetail;
  error?: string;
  notFound?: true;
  twoFactorRequired?: true;
}

function isMappedActionError(
  error: unknown,
): error is PlanServiceError | SharedResourceAuthError {
  return (
    error instanceof PlanServiceError ||
    error instanceof SharedResourceAuthError
  );
}

const TWO_FACTOR_REQUIRED = Symbol('two-factor-required');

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

export async function createPlanCommentThreadAction(
  planId: string,
  body: string,
  anchor?: PlanCommentAnchor,
): Promise<PlanCommentActionResult> {
  return runAction((user) =>
    createPlanCommentThread(user, planId, { body, anchor }),
  );
}

export async function replyToPlanCommentThreadAction(
  planId: string,
  threadId: string,
  body: string,
): Promise<PlanCommentActionResult> {
  return runAction((user) =>
    replyToPlanCommentThread(user, planId, threadId, body),
  );
}

export async function refreshSharedPlanDetailAction(
  planId: string,
): Promise<PlanCommentActionResult> {
  return runAction((user) => getSharedPlan(user, planId));
}

export async function setPlanCommentThreadStatusAction(
  planId: string,
  threadId: string,
  status: 'open' | 'resolved',
): Promise<PlanCommentActionResult> {
  return runAction((user) =>
    setPlanCommentThreadStatus(user, planId, threadId, status),
  );
}
