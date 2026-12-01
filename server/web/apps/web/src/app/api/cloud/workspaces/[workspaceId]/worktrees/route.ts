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

/**
 * Create a worktree in an owned repository project (REG-3022) and, with it,
 * its first chat. The body is the worktree request (`externalId`, `label`,
 * `checkout`) beside the first chat's defaults (`chatId` and the fields the
 * chats POST takes) and New Task's optional `firstMessage`, which the server
 * holds and posts into that chat once it exists (REG-3094). Session and ownership come first; the Cloud Git gate
 * and the deployment readiness switch are the service's, and apply only to an
 * id it has not admitted before. 201 is a worktree with its chat; 202 with
 * `Retry-After` is the same request still working (repeat it, or poll the
 * worktree).
 */
export const POST = cloudRoute(
  ENDPOINT,
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    if (!auth.ok) return auth.response;
    const { workspaceId } = await context.params;
    if (!isUuid(workspaceId)) return cloudWorktreeNotFoundResponse();

    const body = await readCloudWorktreeBody(request);
    if (!body.ok) return body.response;
    // The chat keeps the creating owner's brand for every later bundle build,
    // exactly as the chats POST records it (REG-3042).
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
