import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { canopyApiRefusal } from '@/lib/canopy-api-refusal';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import {
  createSharedPlugin,
  listSharedPlugins,
  SharedPluginServiceError,
} from '@/lib/plugins/shared-plugin-service';

function serializeError(error: unknown): Response | null {
  return error instanceof SharedPluginServiceError
    ? Response.json(error.body ?? { error: error.message }, {
        status: error.status,
      })
    : null;
}

async function authenticate(
  request: Request,
  params: Promise<{ brandNamespace: string }>,
) {
  const brand = await requireBrandForRoute(request, params);
  if (brand instanceof Response) return brand;
  const auth = await getCurrentCanopyApiUser(request);
  return auth.ok ? auth.user : canopyApiRefusal(auth);
}

export const GET = v1Route(
  '[brandNamespace]/plugins',
  async (
    request: Request,
    { params }: { params: Promise<{ brandNamespace: string }> },
  ) => {
    const user = await authenticate(request, params);
    if (user instanceof Response) return user;
    try {
      return Response.json({
        data: await listSharedPlugins(user, new URL(request.url).searchParams),
      });
    } catch (error) {
      const response = serializeError(error);
      if (response) return response;
      throw error;
    }
  },
);

export const POST = v1Route(
  '[brandNamespace]/plugins',
  async (
    request: Request,
    { params }: { params: Promise<{ brandNamespace: string }> },
  ) => {
    const user = await authenticate(request, params);
    if (user instanceof Response) return user;
    try {
      const result = await createSharedPlugin(user, await request.text(), {
        keepPluginPins: true,
      });
      return Response.json(result.plugin, {
        status: result.created ? 201 : 200,
      });
    } catch (error) {
      const response = serializeError(error);
      if (response) return response;
      throw error;
    }
  },
);
