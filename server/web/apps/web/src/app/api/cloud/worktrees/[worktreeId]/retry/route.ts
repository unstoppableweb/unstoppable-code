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

/**
 * Resume a worktree's provisioning from its stored spec (REG-3022) and answer
 * what the create answers: 200 with the worktree and its first chat when it
 * is complete, 202 with `Retry-After` while work remains. The request takes
 * no body: the first chat's id and defaults are the stored ones, so a retry
 * cannot change them. Not a new creation, so neither Cloud Git nor the
 * readiness switch applies; a FAILED or interrupted worktree can always be
 * resumed.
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
