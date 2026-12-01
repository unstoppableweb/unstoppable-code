import { parseCloudWorktreeCombineStartRequest } from '@/lib/cloud/cloud-worktree-combine-contracts';
import { cloudWorktreeCombineService } from '@/lib/cloud/cloud-worktree-combine';
import {
  cloudWorktreeCombineResponse,
  cloudWorktreeNotFoundResponse,
  cloudWorktreeRequestInvalidResponse,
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

interface RouteContext {
  params: Promise<{ worktreeId: string }>;
}

/**
 * Add repository (Task 5): start, or resume, combining the worktree with the
 * selected projects. Strict body `{ operationId, expectedRevision,
 * selectedWorkspaceIds }`; the same operationId and body replays the
 * operation, another body is `cloud-worktree-idempotency-conflict`. It stops
 * and resumes a billable sandbox, so it needs the same-origin wake proof.
 * Starting a new operation needs `CLOUD_WORKTREE_COMBINE_ENABLED`; a saved
 * one resumes without it. `{ operation, worktree }`: 202 with `Retry-After`
 * while pending, committed or cancelling, 200 otherwise.
 */
export const POST = cloudRoute(
  'worktrees/[worktreeId]/combine',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const { worktreeId } = await context.params;
    if (!isUuid(worktreeId)) return cloudWorktreeNotFoundResponse();
    const body = await readCloudWorktreeBody(request);
    if (!body.ok) return body.response;
    const parsed = parseCloudWorktreeCombineStartRequest(body.body);
    if (!parsed.ok) return cloudWorktreeRequestInvalidResponse();
    if (!hasCloudSessionWakeProof(request)) {
      return cloudWorktreeWakeProofRefusal();
    }
    try {
      return cloudWorktreeCombineResponse(
        await cloudWorktreeCombineService().start(
          auth.user.id,
          canonicalizeUuid(worktreeId),
          parsed.value,
        ),
      );
    } catch (error) {
      return cloudWorktreeRouteErrorResponse(error);
    }
  },
);
