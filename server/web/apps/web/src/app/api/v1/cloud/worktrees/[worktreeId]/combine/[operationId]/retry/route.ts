import { cloudWorktreeCombineService } from '@/lib/cloud/cloud-worktree-combine';
import {
  cloudWorktreeCombineResponse,
  cloudWorktreeNotFoundResponse,
  cloudWorktreeRouteErrorResponse,
  cloudWorktreeWakeProofRefusal,
  hasCloudSessionWakeProof,
} from '@/lib/cloud/cloud-worktree-route';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser } from '@/lib/session-user';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ worktreeId: string; operationId: string }>;
}

/**
 * Add repository: retry a saved operation whose materialization failed
 * (Core retries the same frozen additions), then answer it as a read does.
 * Any other state is only read. No body. Core's retry wakes the sandbox, so
 * it needs the same-origin wake proof. Works with the rollout off: it acts
 * on a saved operation only.
 */
export const POST = cloudRoute(
  'worktrees/[worktreeId]/combine/[operationId]/retry',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const { worktreeId, operationId } = await context.params;
    if (!isUuid(worktreeId) || !isUuid(operationId)) {
      return cloudWorktreeNotFoundResponse();
    }
    if (!hasCloudSessionWakeProof(request)) {
      return cloudWorktreeWakeProofRefusal();
    }
    try {
      return cloudWorktreeCombineResponse(
        await cloudWorktreeCombineService().retry(
          auth.user.id,
          canonicalizeUuid(worktreeId),
          canonicalizeUuid(operationId),
        ),
      );
    } catch (error) {
      return cloudWorktreeRouteErrorResponse(error);
    }
  },
);
