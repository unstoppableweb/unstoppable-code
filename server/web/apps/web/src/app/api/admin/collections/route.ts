import { adminRoute } from '@/lib/observability/api-route';
import {
  listSharedCollections,
  serializeCollectionError,
} from '@/lib/collections/collection-service';
import { requireAdminResourceApiUser } from '@/lib/admin/resource-route-support';

export const GET = adminRoute(
  'collections',
  async (request: Request): Promise<Response> => {
    const user = await requireAdminResourceApiUser(request);
    if (user instanceof Response) return user;

    try {
      return Response.json(
        await listSharedCollections(
          user,
          new URL(request.url).searchParams,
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
