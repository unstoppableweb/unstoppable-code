import { requestCatalogBrand } from '@/lib/capabilities/cloud-chat-capability-request';
import {
  cloudWorktreeNotFoundResponse,
  cloudWorktreeResultResponse,
  cloudWorktreeRouteErrorResponse,
  parseCloudWorktreeCreateBody,
  readCloudWorktreeBody,
} from '@/lib/cloud/cloud-worktree-route';
import { cloudWorktreeErrorResponse } from '@/lib/cloud/cloud-worktree-responses';
import { createCloudWorktree } from '@/lib/cloud/cloud-worktrees';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser } from '@/lib/session-user';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ENDPOINT = 'workspaces/[workspaceId]/worktrees';

interface RouteContext {
  params: Promise<{ workspaceId: string }>;
}

export const POST = cloudRoute(
  ENDPOINT,
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const { workspaceId } = await context.params;
    if (!isUuid(workspaceId)) return cloudWorktreeNotFoundResponse();

    const body = await readCloudWorktreeBody(request);
    if (!body.ok) return body.response;
    const parsed = parseCloudWorktreeCreateBody(
      body.body,
      await requestCatalogBrand(request),
    );
    if (!parsed.ok) return cloudWorktreeErrorResponse(parsed.error);

    try {
      const result = await createCloudWorktree(
        auth.user,
        canonicalizeUuid(workspaceId),
        parsed.request,
        parsed.chatDefaults,
        parsed.firstMessage,
      );
      return cloudWorktreeResultResponse(result, 201);
    } catch (error) {
      return cloudWorktreeRouteErrorResponse(error);
    }
  },
);
