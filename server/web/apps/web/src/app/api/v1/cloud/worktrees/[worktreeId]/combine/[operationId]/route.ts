import { cloudWorktreeCombineService } from '@/lib/cloud/cloud-worktree-combine';
import {
  cloudWorktreeCombineResponse,
  cloudWorktreeNotFoundResponse,
  cloudWorktreeRouteErrorResponse,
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
 * Add repository (Task 5): the operation's status, which also advances it
 * one step. Scoped by the worktree and its owner, never by project, so it
 * keeps answering after the worktree moved.
 */
export const GET = cloudRoute(
  'worktrees/[worktreeId]/combine/[operationId]',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const { worktreeId, operationId } = await context.params;
    if (!isUuid(worktreeId) || !isUuid(operationId)) {
      return cloudWorktreeNotFoundResponse();
    }
    try {
      return cloudWorktreeCombineResponse(
        await cloudWorktreeCombineService().read(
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
