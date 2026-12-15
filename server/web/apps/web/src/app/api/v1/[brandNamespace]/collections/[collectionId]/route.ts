import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import {
  deleteSharedCollection,
  getSharedCollection,
  serializeCollectionError,
  updateSharedCollection,
} from '@/lib/collections/collection-service';
import { readPipelinePackageClientVersion } from '@/lib/pipelines/pipeline-package-auth';

interface CollectionRouteContext {
  params: Promise<{ brandNamespace: string; collectionId: string }>;
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export const GET = v1Route(
  '[brandNamespace]/collections/[collectionId]',
  async (
    request: Request,
    { params }: CollectionRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const { collectionId } = await params;
    try {
      return Response.json(
        await getSharedCollection(authResult.user, collectionId, 'standard', {
          clientPackageVersion: readPipelinePackageClientVersion(request),
        }),
      );
    } catch (error) {
      const response = serializeCollectionError(error);
      if (response) return response;
      throw error;
    }
  },
);

export const PUT = v1Route(
  '[brandNamespace]/collections/[collectionId]',
  async (
    request: Request,
    { params }: CollectionRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const { collectionId } = await params;
    try {
      return Response.json(
        await updateSharedCollection(
          authResult.user,
          collectionId,
          await request.text(),
          'standard',
          {
            clientPackageVersion: readPipelinePackageClientVersion(request),
            // CAN-10044 rule C3: the desktop's reviewed plugin pins.
            keepPluginPins: true,
          },
        ),
      );
    } catch (error) {
      const response = serializeCollectionError(error);
      if (response) return response;
      throw error;
    }
  },
);

export const DELETE = v1Route(
  '[brandNamespace]/collections/[collectionId]',
  async (
    request: Request,
    { params }: CollectionRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const { collectionId } = await params;
    try {
      await deleteSharedCollection(authResult.user, collectionId);
      return new Response(null, { status: 204 });
    } catch (error) {
      const response = serializeCollectionError(error);
      if (response) return response;
      throw error;
    }
  },
);
