import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { canopyApiRefusal } from '@/lib/canopy-api-refusal';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import {
  republishWorkspaceTemplateShare,
  getReadableWorkspaceTemplateShare,
  resolveOwnedSourceWorkspaceId,
  revokeWorkspaceTemplateShare,
  serializeWorkspaceTemplateError,
} from '@/lib/workspace-templates/workspace-template-service';
import { isPipelinePackageDigest } from '@canopy/protocol/pipelines';
import { isUuid } from '@/lib/uuid';
import {
  WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER,
  WORKSPACE_TEMPLATE_SHARE_LABEL_PLURAL_LOWER,
} from '@canopy/protocol';
import type { WorkspaceTemplateShareAudience } from '@canopy/protocol';
import { readPipelinePackageClientVersion } from '@/lib/pipelines/pipeline-package-auth';
import { workspaceTemplateReaderVersion } from '@/lib/workspace-templates/workspace-template-core';

interface Context {
  params: Promise<{ brandNamespace: string; externalId: string }>;
}

async function authorized(
  request: Request,
  context: Context,
  action: (
    user: Awaited<ReturnType<typeof getCurrentCanopyApiUser>> & { ok: true },
  ) => Promise<Response>,
): Promise<Response> {
  const brand = await requireBrandForRoute(request, context.params);
  if (brand instanceof Response) return brand;
  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok) return canopyApiRefusal(auth);
  try {
    return await action(auth);
  } catch (error) {
    const response = serializeWorkspaceTemplateError(error);
    if (response) return response;
    if (error instanceof SyntaxError) {
      return Response.json(
        { error: 'Request body must be valid JSON.' },
        { status: 400 },
      );
    }
    throw error;
  }
}

export const PUT = v1Route(
  '[brandNamespace]/workspace-template-shares/[externalId]',
  async (request: Request, context: Context) =>
    authorized(request, context, async ({ user }) => {
      const { externalId } = await context.params;
      const body: unknown = await request.json();
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return Response.json(
          { error: 'Request body must be an object.' },
          { status: 400 },
        );
      }
      const record = body as Record<string, unknown>;
      const audience = record.audience;
      if (
        audience !== undefined &&
        audience !== 'PUBLIC' &&
        audience !== 'TEAM' &&
        audience !== 'ORGANIZATION'
      ) {
        return Response.json({ error: 'Invalid audience.' }, { status: 400 });
      }
      const sourceExternalId = record.sourceCloudWorkspaceExternalId;
      const capabilityPackage = record.capabilityPackage;
      const committedPackageUploadId = record.committedPackageUploadId;
      if (
        sourceExternalId !== undefined &&
        typeof sourceExternalId !== 'string'
      ) {
        return Response.json(
          { error: 'sourceCloudWorkspaceExternalId must be a string.' },
          { status: 400 },
        );
      }
      if (
        capabilityPackage !== undefined &&
        capabilityPackage !== null &&
        (typeof capabilityPackage !== 'object' ||
          Array.isArray(capabilityPackage) ||
          !isPipelinePackageDigest(
            (capabilityPackage as Record<string, unknown>).digest,
          ))
      ) {
        return Response.json(
          { error: 'capabilityPackage.digest must be a package digest.' },
          { status: 400 },
        );
      }
      if (
        committedPackageUploadId !== undefined &&
        (typeof committedPackageUploadId !== 'string' ||
          !isUuid(committedPackageUploadId))
      ) {
        return Response.json(
          { error: 'committedPackageUploadId must be a UUID.' },
          { status: 400 },
        );
      }
      if (
        sourceExternalId !== undefined &&
        capabilityPackage !== undefined &&
        capabilityPackage !== null
      ) {
        return Response.json(
          {
            error: `Web-built ${WORKSPACE_TEMPLATE_SHARE_LABEL_PLURAL_LOWER} cannot attach a whole-share package.`,
          },
          { status: 400 },
        );
      }
      const sourceCloudWorkspaceId = await resolveOwnedSourceWorkspaceId(
        user.id,
        sourceExternalId,
      );
      return Response.json(
        await republishWorkspaceTemplateShare(
          user,
          externalId,
          record.document,
          {
            sourceCloudWorkspaceId,
            ...(capabilityPackage === null
              ? { detachPackage: true }
              : capabilityPackage === undefined
                ? {}
                : {
                    expectedPackageDigest: (
                      capabilityPackage as { digest: string }
                    ).digest,
                  }),
            ...(committedPackageUploadId === undefined
              ? {}
              : { committedPackageUploadId }),
            ...(audience === undefined
              ? {}
              : { audience: audience as WorkspaceTemplateShareAudience }),
            ...(typeof record.teamId === 'string'
              ? { teamId: record.teamId }
              : {}),
            ...(typeof record.organizationId === 'string'
              ? { organizationId: record.organizationId }
              : {}),
          },
        ),
      );
    }),
);

export const GET = v1Route(
  '[brandNamespace]/workspace-template-shares/[externalId]',
  async (request: Request, context: Context) =>
    authorized(request, context, async ({ user }) => {
      const { externalId } = await context.params;
      const share = await getReadableWorkspaceTemplateShare(user, externalId, {
        clientPackageVersion: readPipelinePackageClientVersion(request),
        readerVersion: workspaceTemplateReaderVersion(request),
      });
      if (!share)
        return Response.json({ error: 'Share not found' }, { status: 404 });
      const expectedHashes = new URL(request.url).searchParams.getAll(
        'expectedWorkspaceTemplateContentHash',
      );
      if (
        expectedHashes.length > 1 ||
        (expectedHashes[0] !== undefined &&
          expectedHashes[0] !== share.contentHash)
      ) {
        return Response.json(
          {
            error: `This shared ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER} changed. Refresh and try again.`,
            code: 'workspace_template_share_changed',
          },
          { status: 409 },
        );
      }
      return Response.json(share, {
        headers: { 'Cache-Control': 'private, no-store' },
      });
    }),
);

export const DELETE = v1Route(
  '[brandNamespace]/workspace-template-shares/[externalId]',
  async (request: Request, context: Context) =>
    authorized(request, context, async ({ user }) => {
      const { externalId } = await context.params;
      await revokeWorkspaceTemplateShare(user, externalId);
      return new Response(null, { status: 204 });
    }),
);
