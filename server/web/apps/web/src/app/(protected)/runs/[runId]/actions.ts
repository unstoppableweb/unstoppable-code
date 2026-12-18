'use server';

import { headers } from 'next/headers';
import type {
  SharedRunCommentAnchor,
  SharedRunCommentThreadStatus,
  SharedRunDetail,
} from '@canopy/protocol/runs';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { resolveGatedWebSessionViewer } from '@/lib/plans/plan-web-session';
import {
  createRunCommentThread,
  parseRunCommentThreadStatus,
  replyToRunCommentThread,
  setRunCommentThreadStatus,
} from '@/lib/runs/run-comments';
import { getSharedRunForViewer } from '@/lib/runs/run-service';
import { RunParseError, RunServiceError } from '@/lib/runs/run-errors';
import { withServerActionLog } from '@/lib/observability/server-action';
import { SharedResourceAuthError } from '@/lib/shared-resources/shared-resource-auth';

export interface RunCommentActionResult {
  ok: boolean;
  detail?: SharedRunDetail;
  error?: string;
  /**
   * The viewer's two-factor proof is pending (CAN-10454): nothing was read or
   * written. The view reloads, so the protected route asks them to verify.
   */
  twoFactorRequired?: true;
}

// The failures `toResult` maps onto a user-facing message below: deliberate
// outcomes, not faults, so they are not logged as action failures.
function isMappedActionError(
  error: unknown,
): error is RunServiceError | RunParseError | SharedResourceAuthError {
  return (
    error instanceof RunServiceError ||
    error instanceof RunParseError ||
    // The `teams` gate on org-owned run comments (CAN-2311) throws this from
    // `loadCommentableRun`. Without it the lapse 403 — which names the org's
    // actual remedy ("Subscribe to {plan} to restore team features") — would
    // degrade to the generic fallback below, and a member of a lapsed org would
    // be told only that saving failed. The REST siblings already surface it
    // through `serializeRunError`.
    error instanceof SharedResourceAuthError
  );
}

const TWO_FACTOR_REQUIRED = Symbol('two-factor-required');

// The protected route's gate, in its order: a session, an ACTIVE non-guest
// account, then the two-factor proof (CAN-10454).
function withUser<T>(
  fn: (user: CurrentCanopyApiUser) => Promise<T>,
): Promise<T | null | typeof TWO_FACTOR_REQUIRED> {
  return withServerActionLog(
    'runs/actions',
    async () => {
      const viewer = await resolveGatedWebSessionViewer(await headers());
      if (viewer.status === 'two-factor-required') {
        return TWO_FACTOR_REQUIRED;
      }
      if (viewer.status === 'signed-out') {
        return null;
      }
      return fn(viewer.user);
    },
    { isExpected: isMappedActionError },
  );
}

/** Runs one run action for the session's viewer and maps its outcome. */
async function runAction(
  fn: (user: CurrentCanopyApiUser) => Promise<SharedRunDetail>,
): Promise<RunCommentActionResult> {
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
  detail: SharedRunDetail | null,
  error?: unknown,
): RunCommentActionResult {
  if (detail) {
    return { ok: true, detail };
  }
  if (isMappedActionError(error)) {
    return { ok: false, error: error.message };
  }
  return { ok: false, error: 'Unable to save comment' };
}

/** Server action: author a new comment thread on a run from the web. */
export async function createRunCommentThreadAction(
  runId: string,
  body: string,
  anchor?: SharedRunCommentAnchor,
): Promise<RunCommentActionResult> {
  return runAction((user) =>
    createRunCommentThread(user, runId, { body, anchor }),
  );
}

/** Server action: reply to an existing run comment thread from the web. */
export async function replyToRunCommentThreadAction(
  runId: string,
  threadId: string,
  body: string,
): Promise<RunCommentActionResult> {
  return runAction((user) =>
    replyToRunCommentThread(user, runId, threadId, body),
  );
}

/** Server action: open or resolve a run comment thread from the web. */
export async function setRunCommentThreadStatusAction(
  runId: string,
  threadId: string,
  status: SharedRunCommentThreadStatus,
): Promise<RunCommentActionResult> {
  // Server Actions are reachable as raw POSTs independent of the declared TS
  // parameter type, so validate at the boundary exactly like the REST route
  // does rather than trusting the signature. Without this, an out-of-contract
  // value reached the service and was only incidentally coerced to 'OPEN'.
  let parsedStatus: ReturnType<typeof parseRunCommentThreadStatus>;
  try {
    parsedStatus = parseRunCommentThreadStatus(status);
  } catch (error) {
    return toResult(null, error);
  }
  return runAction((user) =>
    setRunCommentThreadStatus(user, runId, threadId, parsedStatus),
  );
}

/**
 * Server action: refetch the authoritative `SharedRunDetail` (CAN-397). Used by
 * the live `run.detail` subscription and the manual Refresh button to pull fresh
 * state through the durable read path — no new merge logic. The manual path is
 * not optional: the realtime gate is off until CAN-486, so `disabled` is the
 * normal subscription state today.
 */
export async function refreshSharedRunDetailAction(
  runId: string,
): Promise<RunCommentActionResult> {
  return runAction((user) => getSharedRunForViewer(user, runId));
}
