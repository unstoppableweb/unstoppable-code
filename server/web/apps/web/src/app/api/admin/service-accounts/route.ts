import { adminRoute } from '@/lib/observability/api-route';
import {
  createServiceAccount,
  listServiceAccounts,
  serializeServiceAccountAdminError,
} from '@/lib/admin/service-accounts-service';
import { createServiceAccountBodySchema } from '@/lib/admin/service-accounts-schemas';
import {
  parseAdminBody,
  requireHumanAdminApi,
} from '@/lib/admin/route-support';

export const dynamic = 'force-dynamic';

function errorResponse(error: unknown): Response {
  const serialized = serializeServiceAccountAdminError(error);
  return Response.json(
    { error: serialized.error },
    { status: serialized.status },
  );
}

export const GET = adminRoute(
  'service-accounts',
  async (request: Request): Promise<Response> => {
    const auth = await requireHumanAdminApi(request);
    if (!auth.ok) return auth.response;

    try {
      return Response.json(await listServiceAccounts());
    } catch (error) {
      return errorResponse(error);
    }
  },
);

export const POST = adminRoute(
  'service-accounts',
  async (request: Request): Promise<Response> => {
    const auth = await requireHumanAdminApi(request);
    if (!auth.ok) return auth.response;

    const parsed = await parseAdminBody(
      request,
      createServiceAccountBodySchema,
    );
    if (!parsed.ok) return parsed.response;

    try {
      return Response.json(
        await createServiceAccount(parsed.data, auth.principal.id),
        { status: 201 },
      );
    } catch (error) {
      return errorResponse(error);
    }
  },
);
