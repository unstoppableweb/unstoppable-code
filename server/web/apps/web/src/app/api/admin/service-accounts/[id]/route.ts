import { adminRoute } from '@/lib/observability/api-route';
import {
  getServiceAccount,
  serializeServiceAccountAdminError,
  updateServiceAccount,
} from '@/lib/admin/service-accounts-service';
import { updateServiceAccountBodySchema } from '@/lib/admin/service-accounts-schemas';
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
  'service-accounts/[id]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireHumanAdminApi(request);
    if (!auth.ok) return auth.response;

    try {
      return Response.json(await getServiceAccount((await params).id));
    } catch (error) {
      return errorResponse(error);
    }
  },
);

export const PATCH = adminRoute(
  'service-accounts/[id]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireHumanAdminApi(request);
    if (!auth.ok) return auth.response;

    const parsed = await parseAdminBody(
      request,
      updateServiceAccountBodySchema,
    );
    if (!parsed.ok) return parsed.response;

    try {
      return Response.json(
        await updateServiceAccount(
          (await params).id,
          parsed.data,
          auth.principal.id,
        ),
      );
    } catch (error) {
      return errorResponse(error);
    }
  },
);
