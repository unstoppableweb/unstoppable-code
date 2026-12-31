import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { canopyApiRefusal } from '@/lib/canopy-api-refusal';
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
      return canopyApiRefusal(authResult);
    }

    const { runId } = await params;
    try {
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
