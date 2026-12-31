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
  twoFactorRequired?: true;
}

function isMappedActionError(
  error: unknown,
): error is RunServiceError | RunParseError | SharedResourceAuthError {
  return (
    error instanceof RunServiceError ||
    error instanceof RunParseError ||
    error instanceof SharedResourceAuthError
  );
}

const TWO_FACTOR_REQUIRED = Symbol('two-factor-required');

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

export async function createRunCommentThreadAction(
  runId: string,
  body: string,
  anchor?: SharedRunCommentAnchor,
): Promise<RunCommentActionResult> {
  return runAction((user) =>
    createRunCommentThread(user, runId, { body, anchor }),
  );
}

export async function replyToRunCommentThreadAction(
  runId: string,
  threadId: string,
  body: string,
): Promise<RunCommentActionResult> {
  return runAction((user) =>
    replyToRunCommentThread(user, runId, threadId, body),
  );
}

export async function setRunCommentThreadStatusAction(
  runId: string,
  threadId: string,
  status: SharedRunCommentThreadStatus,
): Promise<RunCommentActionResult> {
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

export async function refreshSharedRunDetailAction(
  runId: string,
): Promise<RunCommentActionResult> {
  return runAction((user) => getSharedRunForViewer(user, runId));
}
