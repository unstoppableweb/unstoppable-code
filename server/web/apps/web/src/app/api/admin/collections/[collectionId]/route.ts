import { adminRoute } from '@/lib/observability/api-route';
import {
  deleteSharedCollection,
  getSharedCollection,
  serializeCollectionError,
  updateSharedCollection,
} from '@/lib/collections/collection-service';
import { requireAdminResourceApiUser } from '@/lib/admin/resource-route-support';

interface RouteContext {
  params: Promise<{ collectionId: string }>;
}

export const GET = adminRoute(
  'collections/[collectionId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const user = await requireAdminResourceApiUser(request);
    if (user instanceof Response) return user;
    const { collectionId } = await context.params;

    try {
      return Response.json(
        await getSharedCollection(user, collectionId, 'admin'),
      );
    } catch (error) {
      const response = serializeCollectionError(error);
      if (response) return response;
      throw error;
    }
  },
);

export const PUT = adminRoute(
  'collections/[collectionId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const user = await requireAdminResourceApiUser(request);
    if (user instanceof Response) return user;
    const { collectionId } = await context.params;

    try {
      return Response.json(
        await updateSharedCollection(
          user,
          collectionId,
          await request.text(),
          'admin',
        ),
      );
    } catch (error) {
      const response = serializeCollectionError(error);
      if (response) return response;
      throw error;
    }
  },
);

export const DELETE = adminRoute(
  'collections/[collectionId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const user = await requireAdminResourceApiUser(request);
    if (user instanceof Response) return user;
    const { collectionId } = await context.params;

    try {
      await deleteSharedCollection(user, collectionId, 'admin');
      return new Response(null, { status: 204 });
    } catch (error) {
      const response = serializeCollectionError(error);
      if (response) return response;
      throw error;
    }
  },
);
