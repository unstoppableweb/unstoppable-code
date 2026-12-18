import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import {
  deleteSharedRun,
  getSharedRunForViewer,
  serializeRunError,
} from '@/lib/runs/run-service';
import { parseRunReplyView, runReply } from '@/lib/runs/run-comments-view';

interface RunRouteContext {
  params: Promise<{ brandNamespace: string; runId: string }>;
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export const GET = v1Route(
  '[brandNamespace]/runs/[runId]',
  async (request: Request, { params }: RunRouteContext): Promise<Response> => {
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
      const detail = await getSharedRunForViewer(authResult.user, runId);
      return Response.json(runReply(detail, view));
    } catch (error) {
      const response = serializeRunError(error);
      if (response) return response;
      throw error;
    }
  },
);

/**
 * Unshare (hard-delete) a run. Unlike GET — which resolves the `[runId]`
 * segment as the public `externalId` — DELETE is creator-only and the desktop
 * passes its authoritative `clientLocalRunId`, so the segment is resolved
 * against the `(createdByUserId, clientLocalRunId)` unique. Reuses the GET
 * auth/brand preamble.
 */
export const DELETE = v1Route(
  '[brandNamespace]/runs/[runId]',
  async (request: Request, { params }: RunRouteContext): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const { runId } = await params;
    try {
      return Response.json(await deleteSharedRun(authResult.user, runId));
    } catch (error) {
      const response = serializeRunError(error);
      if (response) return response;
      throw error;
    }
  },
);
