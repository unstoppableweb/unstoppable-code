import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { canopyApiRefusal } from '@/lib/canopy-api-refusal';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import {
  parseRunCommentJsonBody,
  parseRunCommentThreadStatus,
  replyToRunCommentThread,
  setRunCommentThreadStatus,
} from '@/lib/runs/run-comments';
import { parseRunReplyView, runReply } from '@/lib/runs/run-comments-view';
import { serializeRunError } from '@/lib/runs/run-service';

interface RunCommentThreadRouteContext {
  params: Promise<{
    brandNamespace: string;
    runId: string;
    threadId: string;
  }>;
}

export const POST = v1Route(
  '[brandNamespace]/runs/[runId]/comments/[threadId]',
  async (
    request: Request,
    { params }: RunCommentThreadRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return canopyApiRefusal(authResult);
    }

    const { runId, threadId } = await params;
    try {
      const view = parseRunReplyView(request);
      const body = parseRunCommentJsonBody(await request.text());
      const detail = await replyToRunCommentThread(
        authResult.user,
        runId,
        threadId,
        body.body,
      );
      return Response.json(runReply(detail, view));
    } catch (error) {
      const response = serializeRunError(error);
      if (response) return response;
      throw error;
    }
  },
);

export const PATCH = v1Route(
  '[brandNamespace]/runs/[runId]/comments/[threadId]',
  async (
    request: Request,
    { params }: RunCommentThreadRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return canopyApiRefusal(authResult);
    }

    const { runId, threadId } = await params;
    try {
      const view = parseRunReplyView(request);
      const body = parseRunCommentJsonBody(await request.text());
      const detail = await setRunCommentThreadStatus(
        authResult.user,
        runId,
        threadId,
        parseRunCommentThreadStatus(body.status),
      );
      return Response.json(runReply(detail, view));
    } catch (error) {
      const response = serializeRunError(error);
      if (response) return response;
      throw error;
    }
  },
);
