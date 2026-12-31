import {
  cloudWorktreeNotFoundResponse,
  cloudWorktreeResultResponse,
  cloudWorktreeRouteErrorResponse,
} from '@/lib/cloud/cloud-worktree-route';
import { retryCloudWorktreeProvisioning } from '@/lib/cloud/cloud-worktrees';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser } from '@/lib/session-user';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ENDPOINT = 'worktrees/[worktreeId]/retry';

interface RouteContext {
  params: Promise<{ worktreeId: string }>;
}

export const POST = cloudRoute(
  ENDPOINT,
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const { worktreeId } = await context.params;
    if (!isUuid(worktreeId)) return cloudWorktreeNotFoundResponse();

    try {
      return cloudWorktreeResultResponse(
        await retryCloudWorktreeProvisioning(
          auth.user.id,
          canonicalizeUuid(worktreeId),
        ),
        200,
      );
    } catch (error) {
      return cloudWorktreeRouteErrorResponse(error);
    }
  },
);
