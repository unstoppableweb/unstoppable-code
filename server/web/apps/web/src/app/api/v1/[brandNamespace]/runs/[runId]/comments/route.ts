import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import {
  createRunCommentThread,
  parseRunCommentJsonBody,
} from '@/lib/runs/run-comments';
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
      const body = parseRunCommentJsonBody(await request.text());
      return Response.json(
        await createRunCommentThread(authResult.user, runId, {
          body: body.body,
          anchor: body.anchor,
        }),
      );
    } catch (error) {
      const response = serializeRunError(error);
      if (response) return response;
      throw error;
    }
  },
);
