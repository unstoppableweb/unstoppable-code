import {
  getCurrentCanopyApiUser,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import {
  publishSharedCollectionPublicShare,
  revokeSharedCollectionPublicShare,
  serializeCollectionError,
} from '@/lib/collections/collection-service';
import { v1Route } from '@/lib/observability/api-route';

interface Context {
  params: Promise<{ brandNamespace: string; collectionId: string }>;
}

async function authorized(
  request: Request,
  context: Context,
  action: (
    user: CurrentCanopyApiUser,
    collectionId: string,
  ) => Promise<Response>,
): Promise<Response> {
  const brand = await requireBrandForRoute(request, context.params);
  if (brand instanceof Response) return brand;
  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok)
    return Response.json({ error: auth.error }, { status: auth.status });
  const { collectionId } = await context.params;
  try {
    return await action(auth.user, collectionId);
  } catch (error) {
    const response = serializeCollectionError(error);
    if (response) return response;
    throw error;
  }
}

export const POST = v1Route(
  '[brandNamespace]/collections/[collectionId]/public-share',
  (request: Request, context: Context) =>
    authorized(request, context, async (user, collectionId) =>
      Response.json({
        publicShare: await publishSharedCollectionPublicShare(
          user,
          collectionId,
        ),
      }),
    ),
);

export const DELETE = v1Route(
  '[brandNamespace]/collections/[collectionId]/public-share',
  (request: Request, context: Context) =>
    authorized(request, context, async (user, collectionId) => {
      await revokeSharedCollectionPublicShare(user, collectionId);
      return new Response(null, { status: 204 });
    }),
);
