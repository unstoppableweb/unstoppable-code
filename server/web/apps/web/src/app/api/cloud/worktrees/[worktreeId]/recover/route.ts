import { applyCloudWorktreeRecoverAction } from '@/lib/cloud/cloud-worktree-lifecycle-actions';
import {
  cloudWorktreeRecoverActionWakes,
  parseCloudWorktreeRecoverAction,
} from '@/lib/cloud/cloud-worktree-lifecycle-contracts';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import { cloudWorktreeErrorResponse } from '@/lib/cloud/cloud-worktree-responses';
import {
  cloudWorktreeActionResponse,
  cloudWorktreeNotFoundResponse,
  cloudWorktreeRouteErrorResponse,
  cloudWorktreeWakeProofRefusal,
  hasCloudSessionWakeProof,
  readCloudWorktreeBody,
} from '@/lib/cloud/cloud-worktree-route';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser } from '@/lib/session-user';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ENDPOINT = 'worktrees/[worktreeId]/recover';

interface RouteContext {
  params: Promise<{ worktreeId: string }>;
}

/**
 * Recover a repository worktree (REG-3022 C6), one action per request
 * (`cloud-worktree-lifecycle-contracts.ts`): `{ source, expectedRevision,
 * branchName? }` starts an explicit rebuild from the chosen source (a branch
 * only for `pushed-branch`); `{ choice, expectedRevision }` retries or
 * cancels the running rebuild; `{ verify: true, wake? }` verifies the current
 * sandbox, `wake` being the explicit, billable resume a restored worktree
 * needs (same-origin wake proof, then the work owner and spend gate). 202
 * with `Retry-After: 2` while a job still works, 200 otherwise, with
 * `{ worktree, pending, verification? }`. Works with the Cloud Git gate off.
 */
export const POST = cloudRoute(
  ENDPOINT,
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    if (!auth.ok) return auth.response;
    const { worktreeId } = await context.params;
    if (!isUuid(worktreeId)) return cloudWorktreeNotFoundResponse();

    const body = await readCloudWorktreeBody(request);
    if (!body.ok) return body.response;
    const action = parseCloudWorktreeRecoverAction(body.body);
    if (!action.ok) {
      return cloudWorktreeErrorResponse(new CloudWorktreeError(action.code));
    }
    if (
      cloudWorktreeRecoverActionWakes(action.value) &&
      !hasCloudSessionWakeProof(request)
    ) {
      return cloudWorktreeWakeProofRefusal();
    }

    try {
      return cloudWorktreeActionResponse(
        await applyCloudWorktreeRecoverAction(
          auth.user.id,
          canonicalizeUuid(worktreeId),
          action.value,
        ),
      );
    } catch (error) {
      return cloudWorktreeRouteErrorResponse(error);
    }
  },
);
