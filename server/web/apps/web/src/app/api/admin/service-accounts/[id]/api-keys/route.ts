import { adminRoute } from '@/lib/observability/api-route';
import {
  createServiceAccountApiKey,
  listServiceAccountApiKeys,
  serializeServiceAccountAdminError,
} from '@/lib/admin/service-accounts-service';
import { createServiceAccountApiKeyBodySchema } from '@/lib/admin/service-accounts-schemas';
import {
  parseAdminBody,
  requireHumanAdminApi,
} from '@/lib/admin/route-support';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ id: string }>;
}

function errorResponse(error: unknown): Response {
  const serialized = serializeServiceAccountAdminError(error);
  return Response.json(
    { error: serialized.error },
    { status: serialized.status },
  );
}

export const GET = adminRoute(
  'service-accounts/[id]/api-keys',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireHumanAdminApi(request);
    if (!auth.ok) return auth.response;

    try {
      return Response.json(await listServiceAccountApiKeys((await params).id));
    } catch (error) {
      return errorResponse(error);
    }
  },
);

export const POST = adminRoute(
  'service-accounts/[id]/api-keys',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireHumanAdminApi(request);
    if (!auth.ok) return auth.response;

    const parsed = await parseAdminBody(
      request,
      createServiceAccountApiKeyBodySchema,
    );
    if (!parsed.ok) return parsed.response;

    try {
      return Response.json(
        await createServiceAccountApiKey(
          (await params).id,
          parsed.data,
          auth.principal.id,
        ),
        { status: 201 },
      );
    } catch (error) {
      return errorResponse(error);
    }
  },
);
