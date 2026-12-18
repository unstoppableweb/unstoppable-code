import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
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

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

/**
 * Reply to an existing comment thread on a shared run (CAN-397). It answers
 * the run detail, or with `?view=comments` only its comment state.
 */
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
      return jsonError(authResult.status, authResult.error);
    }

    const { runId, threadId } = await params;
    try {
      // `?view=comments` answers only the comment state (CAN-10309).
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

/** Open or resolve a comment thread on a shared run (CAN-397), answering as the reply does. */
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
      return jsonError(authResult.status, authResult.error);
    }

    const { runId, threadId } = await params;
    try {
      // `?view=comments` answers only the comment state (CAN-10309).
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
