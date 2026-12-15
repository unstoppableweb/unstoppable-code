import {
  getCurrentCanopyApiUser,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import {
  deleteSharedPlugin,
  getSharedPluginDetail,
  pluginReaderVersion,
  SharedPluginServiceError,
  updateSharedPlugin,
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
  if (!auth.ok) return jsonError(auth.status, auth.error);
  const { pluginId } = await context.params;
  try {
    return await action(auth.user, pluginId);
  } catch (error) {
    if (error instanceof SharedPluginServiceError)
      return Response.json(error.body ?? { error: error.message }, {
        status: error.status,
      });
    throw error;
  }
}

export const GET = v1Route(
  '[brandNamespace]/plugins/[pluginId]',
  async (request: Request, context: Context) =>
    handleAuthorized(request, context, async (user, pluginId) =>
      Response.json(
        await getSharedPluginDetail(
          user,
          pluginId,
          pluginReaderVersion(request),
        ),
      ),
    ),
);

export const PUT = v1Route(
  '[brandNamespace]/plugins/[pluginId]',
  async (request: Request, context: Context) =>
    handleAuthorized(request, context, async (user, pluginId) =>
      Response.json(
        // CAN-10044 rule L2: the REST update keeps a reviewed commit.
        await updateSharedPlugin(user, pluginId, await request.text(), {
          keepPluginPins: true,
        }),
      ),
    ),
);

export const DELETE = v1Route(
  '[brandNamespace]/plugins/[pluginId]',
  async (request: Request, context: Context) =>
    handleAuthorized(request, context, async (user, pluginId) => {
      await deleteSharedPlugin(user, pluginId);
      return new Response(null, { status: 204 });
    }),
);
