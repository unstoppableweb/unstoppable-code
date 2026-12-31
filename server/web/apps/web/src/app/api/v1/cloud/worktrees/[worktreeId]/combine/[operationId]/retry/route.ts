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
