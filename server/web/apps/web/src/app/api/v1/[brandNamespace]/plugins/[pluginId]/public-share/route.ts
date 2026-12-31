import { requireBrandForRoute } from '@/lib/brand';
import {
  getCurrentCanopyApiUser,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { canopyApiRefusal } from '@/lib/canopy-api-refusal';
import { v1Route } from '@/lib/observability/api-route';
import {
  publishSharedPluginPublicShare,
  revokeSharedPluginPublicShare,
  SharedPluginServiceError,
} from '@/lib/plugins/shared-plugin-service';

interface Context {
  params: Promise<{ brandNamespace: string; pluginId: string }>;
}
const jsonError = (status: number, error: string) =>
  Response.json({ error }, { status });

async function handleAuthorized(
  request: Request,
  context: Context,
  action: (user: CurrentCanopyApiUser, pluginId: string) => Promise<Response>,
): Promise<Response> {
  const brand = await requireBrandForRoute(request, context.params);
  if (brand instanceof Response) return brand;
  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok) return canopyApiRefusal(auth);
  const { pluginId } = await context.params;
  try {
    return await action(auth.user, pluginId);
  } catch (error) {
    if (error instanceof SharedPluginServiceError)
      return jsonError(error.status, error.message);
    throw error;
  }
}

export const POST = v1Route(
  '[brandNamespace]/plugins/[pluginId]/public-share',
  async (request: Request, context: Context) =>
    handleAuthorized(request, context, async (user, pluginId) =>
      Response.json({
        publicShare: await publishSharedPluginPublicShare(user, pluginId),
      }),
    ),
);

export const DELETE = v1Route(
  '[brandNamespace]/plugins/[pluginId]/public-share',
  async (request: Request, context: Context) =>
    handleAuthorized(request, context, async (user, pluginId) => {
      await revokeSharedPluginPublicShare(user, pluginId);
      return new Response(null, { status: 204 });
    }),
);
