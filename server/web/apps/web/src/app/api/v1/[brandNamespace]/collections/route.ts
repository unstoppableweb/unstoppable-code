import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import {
  createSharedCollection,
  listSharedCollections,
  serializeCollectionError,
} from '@/lib/collections/collection-service';
import { readPipelinePackageClientVersion } from '@/lib/pipelines/pipeline-package-auth';

interface CollectionsRouteContext {
  params: Promise<{ brandNamespace: string }>;
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export const GET = v1Route(
  '[brandNamespace]/collections',
  async (
    request: Request,
    { params }: CollectionsRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    try {
      return Response.json(
        await listSharedCollections(
          authResult.user,
          new URL(request.url).searchParams,
        ),
      );
    } catch (error) {
      const response = serializeCollectionError(error);
      if (response) return response;
      throw error;
    }
  },
);

export const POST = v1Route(
  '[brandNamespace]/collections',
  async (
    request: Request,
    { params }: CollectionsRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    try {
      return Response.json(
        await createSharedCollection(authResult.user, await request.text(), {
          clientPackageVersion: readPipelinePackageClientVersion(request),
          // CAN-10044 rule C3: the desktop's reviewed plugin pins.
          keepPluginPins: true,
        }),
        { status: 201 },
      );
    } catch (error) {
      const response = serializeCollectionError(error);
      if (response) return response;
      throw error;
    }
  },
);
