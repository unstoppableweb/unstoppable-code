import {
  WORKSPACE_LABEL,
  type WorkspaceTemplateShareAudience,
} from '@canopy/protocol';
import { requireBrandForRequest } from '@/lib/brand';
import { CloudNotFoundError } from '@/lib/cloud/cloud-service';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { readJsonObjectBody } from '@/lib/cloud/request-body';
import {
  getCloudTemplateShare,
  publishCloudTemplateShare,
  readCloudTemplateShareSource,
  unpublishCloudTemplateShare,
  type CloudTemplateShareCaller,
} from '@/lib/workspace-templates/cloud-template-share';
import { serializeWorkspaceTemplateError } from '@/lib/workspace-templates/workspace-template-service';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ workspaceId: string }>;
}

/**
 * Browser-session seam for the workspace settings dialog's Share tab, over
 * the service the web core's `core.workspace.templateShare.*` also calls.
 */

async function shareContext(
  request: Request,
  context: RouteContext,
): Promise<CloudTemplateShareCaller | Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response) return brand;
  const user = await getCanopyApiUserForWebSession(request);
  if (!user) return jsonError(401, 'unauthorized');
  const { workspaceId } = await context.params;
  return { user, brandExternalId: brand.id, workspaceId, request };
}

function refusal(error: unknown): Response {
  if (error instanceof CloudNotFoundError) {
    return jsonError(404, `${WORKSPACE_LABEL} not found.`);
  }
  const response = serializeWorkspaceTemplateError(error);
  if (response) return response;
  throw error;
}

function readAudienceInput(body: Record<string, unknown>):
  | {
      audience: WorkspaceTemplateShareAudience;
      teamId?: string;
      organizationId?: string;
    }
  | Response {
  const audience = body.audience ?? 'PUBLIC';
  if (
    audience !== 'PUBLIC' &&
    audience !== 'TEAM' &&
    audience !== 'ORGANIZATION'
  )
    return jsonError(400, 'Invalid audience.');
  if (body.teamId !== undefined && typeof body.teamId !== 'string')
    return jsonError(400, 'teamId must be a string.');
  if (
    body.organizationId !== undefined &&
    typeof body.organizationId !== 'string'
  )
    return jsonError(400, 'organizationId must be a string.');
  return {
    audience,
    ...(typeof body.teamId === 'string' ? { teamId: body.teamId } : {}),
    ...(typeof body.organizationId === 'string'
      ? { organizationId: body.organizationId }
      : {}),
  };
}

export const GET = cloudRoute(
  'workspaces/[workspaceId]/template-share',
  async (request: Request, context: RouteContext) => {
    const resolved = await shareContext(request, context);
    if (resolved instanceof Response) return resolved;
    try {
      return Response.json({ share: await getCloudTemplateShare(resolved) });
    } catch (error) {
      return refusal(error);
    }
  },
);

export const POST = cloudRoute(
  'workspaces/[workspaceId]/template-share',
  async (request: Request, context: RouteContext) => {
    const resolved = await shareContext(request, context);
    if (resolved instanceof Response) return resolved;
    try {
      const parsedBody = await readJsonObjectBody(request);
      if (!parsedBody.ok) return parsedBody.response;
      const audience = readAudienceInput(parsedBody.body);
      if (audience instanceof Response) return audience;
      const { share, created } = await publishCloudTemplateShare(
        resolved,
        await readCloudTemplateShareSource(resolved),
        { draft: parsedBody.body.draft, ...audience },
      );
      return Response.json({ share }, { status: created ? 201 : 200 });
    } catch (error) {
      return refusal(error);
    }
  },
);

export const DELETE = cloudRoute(
  'workspaces/[workspaceId]/template-share',
  async (request: Request, context: RouteContext) => {
    const resolved = await shareContext(request, context);
    if (resolved instanceof Response) return resolved;
    try {
      await unpublishCloudTemplateShare(
        resolved,
        await readCloudTemplateShareSource(resolved),
      );
      return new Response(null, { status: 204 });
    } catch (error) {
      return refusal(error);
    }
  },
);
