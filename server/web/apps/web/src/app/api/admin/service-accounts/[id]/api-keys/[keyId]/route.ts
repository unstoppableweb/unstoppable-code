import { adminRoute } from '@/lib/observability/api-route';
import {
  deleteServiceAccountApiKey,
  serializeServiceAccountAdminError,
} from '@/lib/admin/service-accounts-service';
import { requireHumanAdminApi } from '@/lib/admin/route-support';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ id: string; keyId: string }>;
}

function errorResponse(error: unknown): Response {
  const serialized = serializeServiceAccountAdminError(error);
  return Response.json(
    { error: serialized.error },
    { status: serialized.status },
  );
}

export const DELETE = adminRoute(
  'service-accounts/[id]/api-keys/[keyId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireHumanAdminApi(request);
    if (!auth.ok) return auth.response;

    try {
      const { id, keyId } = await params;
      await deleteServiceAccountApiKey(id, keyId, auth.principal.id);
      return new Response(null, { status: 204 });
    } catch (error) {
      return errorResponse(error);
    }
  },
);
