import { parseCloudWorktreeCombineCancelRequest } from '@/lib/cloud/cloud-worktree-combine-contracts';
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
  params: Promise<{ worktreeId: string; operationId: string }>;
}

export const POST = cloudRoute(
  'worktrees/[worktreeId]/combine/[operationId]/cancel',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const { worktreeId, operationId } = await context.params;
    if (!isUuid(worktreeId) || !isUuid(operationId)) {
      return cloudWorktreeNotFoundResponse();
    }
    const body = await readCloudWorktreeBody(request);
    if (!body.ok) return body.response;
    const parsed = parseCloudWorktreeCombineCancelRequest(body.body);
    if (!parsed.ok) return cloudWorktreeRequestInvalidResponse();
    if (!hasCloudSessionWakeProof(request)) {
      return cloudWorktreeWakeProofRefusal();
    }
    try {
      return cloudWorktreeCombineResponse(
        await cloudWorktreeCombineService().cancel(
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
