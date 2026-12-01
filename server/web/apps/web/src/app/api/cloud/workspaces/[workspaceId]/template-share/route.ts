import {
  WORKSPACE_LABEL,
  workspaceTemplateSharePath,
  type WorkspaceTemplateShareAudience,
} from '@canopy/protocol';
import { requireBrandForRequest } from '@/lib/brand';
import {
  CloudNotFoundError,
  getWorkspaceCapabilityDefaults,
  getWorkspaceSettings,
} from '@/lib/cloud/cloud-service';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { readJsonObjectBody } from '@/lib/cloud/request-body';
import {
  applyWorkspaceTemplateSettingsDraft,
  buildWorkspaceTemplateDocumentForUser,
} from '@/lib/workspace-templates/build-document';
import {
  hashWorkspaceTemplateDocument,
  listWorkspaceTemplateShares,
  publishWorkspaceTemplateShareForSource,
  resolveOwnedSourceWorkspaceId,
  revokeWorkspaceTemplateShare,
  serializeWorkspaceTemplateError,
} from '@/lib/workspace-templates/workspace-template-service';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ workspaceId: string }>;
}

/**
 * Browser-session seam for the workspace settings dialog's Share tab.
 *
 * The publish contract itself lives on the source-agnostic
 * `/api/v1/[brandNamespace]/workspace-template-shares` route, but a browser
 * client cannot build the document: inlining custom skills and mapping
 * `marketplace:<uuid>` selections back to portable GitHub refs are both
 * server-side reads. This route builds the document from the caller's own
 * workspace settings and then calls the same service the v1 route does, so
 * both authors share one identity and one hash.
 */

interface ShareContext {
  user: NonNullable<Awaited<ReturnType<typeof getCanopyApiUserForWebSession>>>;
  brandExternalId: string;
  workspaceId: string;
  /** Scopes the owned-workspace read so settings and owner share one query. */
  request: Request;
}

async function shareContext(
  request: Request,
  context: RouteContext,
): Promise<ShareContext | Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response) return brand;
  const user = await getCanopyApiUserForWebSession(request);
  if (!user) return jsonError(401, 'unauthorized');
  const { workspaceId } = await context.params;
  return { user, brandExternalId: brand.id, workspaceId, request };
}

/**
 * The source workspace's owner (CAN-3458). The document resolves its refs
 * through that owner's lanes, as the workspace's own chats do.
 */
async function workspaceOwnerOrganizationId(
  resolved: ShareContext,
): Promise<number | null> {
  const defaults = await getWorkspaceCapabilityDefaults(
    resolved.user.id,
    resolved.workspaceId,
    resolved.request,
  );
  return defaults.ownerOrganizationId;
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

/**
 * Current share state plus freshness. `upToDate` compares the stored pin
 * against a freshly built document rather than asking the client to hash
 * anything — the client stores the server hash verbatim.
 */
export const GET = cloudRoute(
  'workspaces/[workspaceId]/template-share',
  async (request: Request, context: RouteContext) => {
    const resolved = await shareContext(request, context);
    if (resolved instanceof Response) return resolved;
    try {
      const settings = await getWorkspaceSettings(
        resolved.user.id,
        resolved.workspaceId,
        resolved.request,
      );
      const externalId = settings.sharedTemplateExternalId ?? null;
      if (externalId === null) {
        return Response.json({ share: null });
      }
      const built = await buildWorkspaceTemplateDocumentForUser(
        resolved.user,
        resolved.brandExternalId,
        settings,
        await workspaceOwnerOrganizationId(resolved),
        resolved.user.id,
      );
      const summary = (
        await listWorkspaceTemplateShares(resolved.user)
      ).shares.find((candidate) => candidate.externalId === externalId);
      if (!summary) return Response.json({ share: null });
      return Response.json({
        share: {
          externalId,
          sharePath: workspaceTemplateSharePath(externalId),
          pinnedContentHash: settings.sharedTemplateContentHash ?? null,
          upToDate:
            settings.sharedTemplateContentHash ===
            hashWorkspaceTemplateDocument(built.document),
          omitted: built.omitted,
          audience: summary.audience,
          owner: summary.owner,
        },
      });
    } catch (error) {
      if (error instanceof CloudNotFoundError) {
        return jsonError(404, `${WORKSPACE_LABEL} not found.`);
      }
      const response = serializeWorkspaceTemplateError(error);
      if (response) return response;
      throw error;
    }
  },
);

/** Publish on first share, republish in place afterwards. */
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
      const persistedSettings = await getWorkspaceSettings(
        resolved.user.id,
        resolved.workspaceId,
        resolved.request,
      );
      const appliedDraft = applyWorkspaceTemplateSettingsDraft(
        persistedSettings,
        parsedBody.body.draft,
      );
      if (!appliedDraft.ok) return jsonError(400, appliedDraft.error);
      const settings = appliedDraft.settings;
      const built = await buildWorkspaceTemplateDocumentForUser(
        resolved.user,
        resolved.brandExternalId,
        settings,
        await workspaceOwnerOrganizationId(resolved),
        resolved.user.id,
      );
      const sourceCloudWorkspaceId = await resolveOwnedSourceWorkspaceId(
        resolved.user.id,
        persistedSettings.externalId,
      );
      if (sourceCloudWorkspaceId === undefined) {
        throw new Error('Cloud workspace source identity is required.');
      }
      const published = await publishWorkspaceTemplateShareForSource(
        resolved.user,
        sourceCloudWorkspaceId,
        built.document,
        { skillPackages: built.skillPackages, ...audience },
      );
      const summary = (
        await listWorkspaceTemplateShares(resolved.user)
      ).shares.find(
        (candidate) => candidate.externalId === published.externalId,
      );
      return Response.json(
        {
          share: {
            externalId: published.externalId,
            sharePath: published.sharePath,
            pinnedContentHash: published.pinnedContentHash,
            upToDate: true,
            omitted: built.omitted,
            audience: summary?.audience ?? audience.audience,
            ...(summary ? { owner: summary.owner } : {}),
          },
        },
        { status: published.created ? 201 : 200 },
      );
    } catch (error) {
      if (error instanceof CloudNotFoundError) {
        return jsonError(404, `${WORKSPACE_LABEL} not found.`);
      }
      const response = serializeWorkspaceTemplateError(error);
      if (response) return response;
      throw error;
    }
  },
);

/** Stop sharing: revokes the link and clears the workspace's stored pin. */
export const DELETE = cloudRoute(
  'workspaces/[workspaceId]/template-share',
  async (request: Request, context: RouteContext) => {
    const resolved = await shareContext(request, context);
    if (resolved instanceof Response) return resolved;
    try {
      const settings = await getWorkspaceSettings(
        resolved.user.id,
        resolved.workspaceId,
        resolved.request,
      );
      const externalId = settings.sharedTemplateExternalId ?? null;
      if (externalId !== null) {
        await revokeWorkspaceTemplateShare(resolved.user, externalId);
      }
      return new Response(null, { status: 204 });
    } catch (error) {
      if (error instanceof CloudNotFoundError) {
        return jsonError(404, `${WORKSPACE_LABEL} not found.`);
      }
      const response = serializeWorkspaceTemplateError(error);
      if (response) return response;
      throw error;
    }
  },
);
