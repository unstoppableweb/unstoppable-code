import { requireAdminApi } from '@/lib/admin/route-support';
import {
  createAiGatewayModelFamily,
  listAiGatewayModelFamiliesForAdmin,
} from '@/lib/ai-gateway-models/admin/family-admin-service';
import {
  aiGatewayAdminErrorResponse,
  parseAiGatewayAdminBody,
} from '@/lib/ai-gateway-models/admin/route-support';
import { createAiGatewayModelFamilyBodySchema } from '@/lib/ai-gateway-models/admin/schemas';
import { adminRoute } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

export const GET = adminRoute(
  'ai-gateway/families',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await listAiGatewayModelFamiliesForAdmin(
          new URL(request.url).searchParams.get('includeInactive') === 'true',
        ),
      );
    } catch (error) {
      return aiGatewayAdminErrorResponse(error);
    }
  },
);

export const POST = adminRoute(
  'ai-gateway/families',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    const parsed = await parseAiGatewayAdminBody(
      request,
      createAiGatewayModelFamilyBodySchema,
    );
    if (!parsed.ok) return parsed.response;
    try {
      const family = await createAiGatewayModelFamily(
        parsed.data,
        auth.principal.id,
      );
      return Response.json(family, {
        status: 201,
        headers: { ETag: `"${family.revision}"` },
      });
    } catch (error) {
      return aiGatewayAdminErrorResponse(error);
    }
  },
);
