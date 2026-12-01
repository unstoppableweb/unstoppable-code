import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import {
  createWorkspaceTemplateShare,
  listWorkspaceTemplateShares,
  resolveOwnedSourceWorkspaceId,
  serializeWorkspaceTemplateError,
} from '@/lib/workspace-templates/workspace-template-service';
import { isPipelinePackageDigest } from '@canopy/protocol/pipelines';
import { isUuid } from '@/lib/uuid';
import { WORKSPACE_TEMPLATE_SHARE_LABEL_PLURAL_LOWER } from '@canopy/protocol';
import type { WorkspaceTemplateShareAudience } from '@canopy/protocol';

interface Context {
  params: Promise<{ brandNamespace: string }>;
}

function readAudience(record: Record<string, unknown>):
  | {
      audience?: WorkspaceTemplateShareAudience;
      teamId?: string;
      organizationId?: string;
    }
  | Response {
  const audience = record.audience;
  if (
    audience !== undefined &&
    audience !== 'PUBLIC' &&
    audience !== 'TEAM' &&
    audience !== 'ORGANIZATION'
  ) {
    return Response.json({ error: 'Invalid audience.' }, { status: 400 });
  }
  const teamId = typeof record.teamId === 'string' ? record.teamId : undefined;
  const organizationId =
    typeof record.organizationId === 'string'
      ? record.organizationId
      : undefined;
  return {
    ...(audience === undefined ? {} : { audience }),
    ...(teamId === undefined ? {} : { teamId }),
    ...(organizationId === undefined ? {} : { organizationId }),
  };
}

export const GET = v1Route(
  '[brandNamespace]/workspace-template-shares',
  async (request: Request, context: Context): Promise<Response> => {
    const brand = await requireBrandForRoute(request, context.params);
    if (brand instanceof Response) return brand;
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok)
      return Response.json({ error: auth.error }, { status: auth.status });
    try {
      return Response.json(
        await listWorkspaceTemplateShares(
          auth.user,
          new URL(request.url).searchParams,
        ),
      );
    } catch (error) {
      const response = serializeWorkspaceTemplateError(error);
      if (response) return response;
      throw error;
    }
  },
);

export const POST = v1Route(
  '[brandNamespace]/workspace-template-shares',
  async (request: Request, context: Context): Promise<Response> => {
    const brand = await requireBrandForRoute(request, context.params);
    if (brand instanceof Response) return brand;
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) {
      return Response.json({ error: auth.error }, { status: auth.status });
    }
    try {
      const body: unknown = await request.json();
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return Response.json(
          { error: 'Request body must be an object.' },
          { status: 400 },
        );
      }
      const record = body as Record<string, unknown>;
      const audience = readAudience(record);
      if (audience instanceof Response) return audience;
      const sourceExternalId = record.sourceCloudWorkspaceExternalId;
      const clientPublicationKey = record.clientPublicationKey;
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
        clientPublicationKey !== undefined &&
        typeof clientPublicationKey !== 'string'
      ) {
        return Response.json(
          { error: 'clientPublicationKey must be a string.' },
          { status: 400 },
        );
      }
      if (
        sourceExternalId !== undefined &&
        clientPublicationKey !== undefined
      ) {
        return Response.json(
          {
            error:
              'Choose either sourceCloudWorkspaceExternalId or clientPublicationKey.',
          },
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
        auth.user.id,
        sourceExternalId,
      );
      return Response.json(
        await createWorkspaceTemplateShare(auth.user, record.document, {
          ...(sourceCloudWorkspaceId === undefined
            ? {}
            : { sourceCloudWorkspaceId }),
          ...(clientPublicationKey === undefined
            ? {}
            : { clientPublicationKey }),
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
          ...audience,
        }),
        { status: 201 },
      );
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
  },
);
