import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import {
  createRunCommentThread,
  parseRunCommentJsonBody,
} from '@/lib/runs/run-comments';
import { parseRunReplyView, runReply } from '@/lib/runs/run-comments-view';
import { serializeRunError } from '@/lib/runs/run-service';

interface RunCommentsRouteContext {
  params: Promise<{ brandNamespace: string; runId: string }>;
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

/**
 * Author a new comment thread on a shared run (CAN-397). `[runId]` here is the
 * run's public `externalId` — the same segment GET resolves, NOT the
 * `clientLocalRunId` that DELETE uses. Commenting requires read access only, so
 * any non-member (and any unknown run) gets a uniform 404 from the service.
 * It answers the run detail, or with `?view=comments` only its comment state.
 */
export const POST = v1Route(
  '[brandNamespace]/runs/[runId]/comments',
  async (
    request: Request,
    { params }: RunCommentsRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const { runId } = await params;
    try {
      // `?view=comments` answers only the comment state (CAN-10309).
      const view = parseRunReplyView(request);
      const body = parseRunCommentJsonBody(await request.text());
      const detail = await createRunCommentThread(authResult.user, runId, {
        body: body.body,
        anchor: body.anchor,
      });
      return Response.json(runReply(detail, view));
    } catch (error) {
      const response = serializeRunError(error);
      if (response) return response;
      throw error;
    }
  },
);
